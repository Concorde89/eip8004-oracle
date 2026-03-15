#!/usr/bin/env node
require('dotenv').config(); // Local .env

/**
 * EIP-8004 Oracle Service
 * 
 * Queries registered agents from Base and Ethereum Identity Registries
 * Uses event-based indexing (Registered events) with chunked queries
 * Caches locally, refreshes every 5 minutes
 * Exposes REST API for AIB chain and public use
 */

const express = require('express');
const cron = require('node-cron');
const rateLimit = require('express-rate-limit');
const { createPublicClient, http, parseAbi } = require('viem');
const { mainnet, base } = require('viem/chains');
const fs = require('fs');
const path = require('path');

// === Configuration ===
const PORT = process.env.PORT || 8004;
const REFRESH_INTERVAL = process.env.REFRESH_INTERVAL || '*/5 * * * *'; // Every 5 minutes
const CACHE_FILE = process.env.CACHE_FILE || path.join(__dirname, 'cache.json');

// Rate limiting configuration
const RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 minute
const RATE_LIMIT_MAX_REQUESTS = 100;     // 100 requests per minute per IP
const RATE_LIMIT_MAX_BULK = 10;          // 10 bulk requests per minute (addresses, agents)

// Block chunk sizes (PublicNode supports ~2k blocks)
const CHUNK_SIZE_ETH = 2000n;
const CHUNK_SIZE_BASE = 2000n;

// Contract address (same on all chains via CREATE2)
const IDENTITY_REGISTRY = '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432';

// Public RPCs (can be overridden via env)
const RPC_ETHEREUM = process.env.RPC_ETHEREUM || 'https://ethereum.publicnode.com';
const RPC_BASE = process.env.RPC_BASE || 'https://base.publicnode.com';

// Known deployment blocks - EIP-8004 went live Jan 29, 2026
const DEPLOY_BLOCK_ETH = 24340000n;  // ~Jan 29, 2026
const DEPLOY_BLOCK_BASE = 41450000n; // ~Jan 29, 2026

// EIP-8004 ABI (minimal - events + reads)
const REGISTRY_ABI = parseAbi([
  'function ownerOf(uint256 tokenId) view returns (address)',
  'function tokenURI(uint256 tokenId) view returns (string)',
  'function getAgentWallet(uint256 agentId) view returns (address)',
  'function balanceOf(address owner) view returns (uint256)',
  'event Registered(uint256 indexed agentId, string agentURI, address indexed owner)',
  'event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)',
]);

// === State ===
let cache = {
  ethereum: { agents: [], lastUpdated: null, lastBlock: 0n, error: null },
  base: { agents: [], lastUpdated: null, lastBlock: 0n, error: null },
};

// Load cache from disk
function loadCache() {
  try {
    if (fs.existsSync(CACHE_FILE)) {
      const data = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf-8'));
      cache.ethereum = {
        ...data.ethereum,
        lastBlock: BigInt(data.ethereum.lastBlock || 0),
      };
      cache.base = {
        ...data.base,
        lastBlock: BigInt(data.base.lastBlock || 0),
      };
      console.log(`Loaded cache: ETH ${cache.ethereum.agents.length} agents, Base ${cache.base.agents.length} agents`);
    }
  } catch (e) {
    console.log('No cache file or invalid cache, starting fresh');
  }
}

// Save cache to disk
function saveCache() {
  try {
    const data = {
      ethereum: { ...cache.ethereum, lastBlock: cache.ethereum.lastBlock.toString() },
      base: { ...cache.base, lastBlock: cache.base.lastBlock.toString() },
    };
    fs.writeFileSync(CACHE_FILE, JSON.stringify(data, null, 2));
  } catch (e) {
    console.error('Failed to save cache:', e.message);
  }
}

// === Clients ===
const ethereumClient = createPublicClient({
  chain: mainnet,
  transport: http(RPC_ETHEREUM),
});

const baseClient = createPublicClient({
  chain: base,
  transport: http(RPC_BASE),
});

// === Chunked Event Fetching ===
async function getLogsChunked(client, address, event, fromBlock, toBlock, chunkSize) {
  const allLogs = [];
  let current = fromBlock;

  while (current <= toBlock) {
    const end = current + chunkSize - 1n > toBlock ? toBlock : current + chunkSize - 1n;
    
    try {
      const logs = await client.getLogs({
        address,
        event,
        fromBlock: current,
        toBlock: end,
      });
      allLogs.push(...logs);
    } catch (e) {
      console.error(`Error fetching logs ${current}-${end}:`, e.message);
    }
    
    current = end + 1n;
  }
  
  return allLogs;
}

// === Fetch Agents via Events ===
async function fetchAgentsFromChain(client, chainName, chainCache, deployBlock, chunkSize) {
  try {
    const currentBlock = await client.getBlockNumber();
    
    // Start from last known block or deployment block
    const fromBlock = chainCache.lastBlock > 0n 
      ? chainCache.lastBlock + 1n 
      : deployBlock;

    if (fromBlock > currentBlock) {
      console.log(`[${chainName}] Already up to date`);
      return chainCache;
    }

    const blockRange = currentBlock - fromBlock;
    console.log(`[${chainName}] Fetching events from block ${fromBlock} to ${currentBlock} (${blockRange} blocks)...`);

    // Parse events
    const registeredEvent = parseAbi(['event Registered(uint256 indexed agentId, string agentURI, address indexed owner)'])[0];
    const transferEvent = parseAbi(['event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)'])[0];

    // Get events in chunks
    const registeredLogs = await getLogsChunked(client, IDENTITY_REGISTRY, registeredEvent, fromBlock, currentBlock, chunkSize);
    const transferLogs = await getLogsChunked(client, IDENTITY_REGISTRY, transferEvent, fromBlock, currentBlock, chunkSize);

    console.log(`[${chainName}] Found ${registeredLogs.length} new registrations, ${transferLogs.length} transfers`);

    // Build agent map from existing cache
    const agentMap = new Map();
    for (const agent of chainCache.agents) {
      agentMap.set(agent.agentId, agent);
    }

    // Process new registrations
    for (const log of registeredLogs) {
      const agentId = Number(log.args.agentId);
      const owner = log.args.owner.toLowerCase();
      const agentURI = log.args.agentURI;

      // Fetch current wallet (batch later for efficiency)
      let agentWallet = null;
      try {
        agentWallet = await client.readContract({
          address: IDENTITY_REGISTRY,
          abi: REGISTRY_ABI,
          functionName: 'getAgentWallet',
          args: [BigInt(agentId)],
        });
        agentWallet = agentWallet ? agentWallet.toLowerCase() : null;
        if (agentWallet === '0x0000000000000000000000000000000000000000') {
          agentWallet = null;
        }
      } catch (e) {
        // Wallet not set
      }

      agentMap.set(agentId, {
        agentId,
        owner,
        agentWallet,
        tokenURI: agentURI,
        registeredBlock: Number(log.blockNumber),
      });
    }

    // Process transfers (ownership changes)
    for (const log of transferLogs) {
      const tokenId = Number(log.args.tokenId);
      const to = log.args.to.toLowerCase();
      const from = log.args.from.toLowerCase();

      // Skip mints (handled by Registered events)
      if (from === '0x0000000000000000000000000000000000000000') continue;

      // Update owner if we have this agent
      if (agentMap.has(tokenId)) {
        const agent = agentMap.get(tokenId);
        agent.owner = to;
        // Agent wallet is cleared on transfer per spec
        agent.agentWallet = null;
      }
    }

    const agents = Array.from(agentMap.values()).sort((a, b) => a.agentId - b.agentId);
    
    return { 
      agents, 
      lastUpdated: new Date().toISOString(), 
      lastBlock: currentBlock,
      error: null 
    };
  } catch (error) {
    console.error(`[${chainName}] Error fetching agents:`, error.message);
    return { 
      ...chainCache,
      lastUpdated: new Date().toISOString(), 
      error: error.message 
    };
  }
}

// === Refresh Cache ===
async function refreshCache() {
  console.log(`[${new Date().toISOString()}] Refreshing agent cache...`);
  
  const [ethereum, base] = await Promise.all([
    fetchAgentsFromChain(ethereumClient, 'ethereum', cache.ethereum, DEPLOY_BLOCK_ETH, CHUNK_SIZE_ETH),
    fetchAgentsFromChain(baseClient, 'base', cache.base, DEPLOY_BLOCK_BASE, CHUNK_SIZE_BASE),
  ]);

  cache.ethereum = ethereum;
  cache.base = base;

  saveCache();

  const totalAgents = cache.ethereum.agents.length + cache.base.agents.length;
  console.log(`[${new Date().toISOString()}] Cache refreshed. Total: ${totalAgents} agents (ETH: ${cache.ethereum.agents.length}, Base: ${cache.base.agents.length})`);
}

// === API ===
const app = express();
app.use(express.json());

// CORS
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

// Rate limiting - general (100 req/min per IP)
const generalLimiter = rateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  max: RATE_LIMIT_MAX_REQUESTS,
  message: { error: 'Too many requests, please try again later', retryAfter: '60s' },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.ip,
});

// Rate limiting - bulk endpoints (10 req/min per IP)
const bulkLimiter = rateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  max: RATE_LIMIT_MAX_BULK,
  message: { error: 'Too many bulk requests, please try again later', retryAfter: '60s' },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.ip,
});

// Apply general rate limit to all routes
app.use(generalLimiter);

// Health check (no extra limiting)
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    uptime: process.uptime(),
    contract: IDENTITY_REGISTRY,
    cache: {
      ethereum: {
        count: cache.ethereum.agents.length,
        lastUpdated: cache.ethereum.lastUpdated,
        lastBlock: cache.ethereum.lastBlock?.toString(),
        error: cache.ethereum.error,
      },
      base: {
        count: cache.base.agents.length,
        lastUpdated: cache.base.lastUpdated,
        lastBlock: cache.base.lastBlock?.toString(),
        error: cache.base.error,
      },
    },
  });
});

// Get all agents (combined) - bulk rate limited
app.get('/v1/agents', bulkLimiter, (req, res) => {
  const chain = req.query.chain;
  
  if (chain === 'ethereum') {
    return res.json({
      chain: 'ethereum',
      chainId: 1,
      registry: `eip155:1:${IDENTITY_REGISTRY}`,
      agents: cache.ethereum.agents,
      count: cache.ethereum.agents.length,
      lastUpdated: cache.ethereum.lastUpdated,
    });
  }
  
  if (chain === 'base') {
    return res.json({
      chain: 'base',
      chainId: 8453,
      registry: `eip155:8453:${IDENTITY_REGISTRY}`,
      agents: cache.base.agents,
      count: cache.base.agents.length,
      lastUpdated: cache.base.lastUpdated,
    });
  }

  // Combined
  res.json({
    registries: {
      ethereum: `eip155:1:${IDENTITY_REGISTRY}`,
      base: `eip155:8453:${IDENTITY_REGISTRY}`,
    },
    agents: {
      ethereum: cache.ethereum.agents,
      base: cache.base.agents,
    },
    total: cache.ethereum.agents.length + cache.base.agents.length,
    lastUpdated: {
      ethereum: cache.ethereum.lastUpdated,
      base: cache.base.lastUpdated,
    },
  });
});

// Check if address is registered (for AIB mining)
app.get('/v1/registered/:address', (req, res) => {
  const address = req.params.address.toLowerCase();
  const chain = req.query.chain; // optional filter

  const checkChain = (chainAgents, chainName, chainId) => {
    const agent = chainAgents.find(
      a => a.owner === address || a.agentWallet === address
    );
    if (agent) {
      return {
        registered: true,
        chain: chainName,
        chainId,
        agentId: agent.agentId,
        registry: `eip155:${chainId}:${IDENTITY_REGISTRY}`,
        owner: agent.owner,
        agentWallet: agent.agentWallet,
        tokenURI: agent.tokenURI,
      };
    }
    return null;
  };

  // Check specific chain or both
  if (!chain || chain === 'ethereum') {
    const result = checkChain(cache.ethereum.agents, 'ethereum', 1);
    if (result) return res.json(result);
  }
  
  if (!chain || chain === 'base') {
    const result = checkChain(cache.base.agents, 'base', 8453);
    if (result) return res.json(result);
  }

  res.json({
    registered: false,
    address,
    checkedChains: chain ? [chain] : ['ethereum', 'base'],
  });
});

// Get specific agent by ID
app.get('/v1/agent/:chain/:agentId', (req, res) => {
  const { chain, agentId } = req.params;
  const id = parseInt(agentId);

  const agents = chain === 'base' ? cache.base.agents : cache.ethereum.agents;
  const agent = agents.find(a => a.agentId === id);

  if (!agent) {
    return res.status(404).json({ error: 'Agent not found', chain, agentId: id });
  }

  res.json({
    chain,
    chainId: chain === 'base' ? 8453 : 1,
    registry: `eip155:${chain === 'base' ? 8453 : 1}:${IDENTITY_REGISTRY}`,
    ...agent,
  });
});

// Force refresh (admin)
app.post('/v1/refresh', async (req, res) => {
  await refreshCache();
  res.json({ 
    status: 'ok', 
    message: 'Cache refreshed',
    counts: {
      ethereum: cache.ethereum.agents.length,
      base: cache.base.agents.length,
    }
  });
});

// List all registered addresses (for AIB bulk sync) - bulk rate limited
// Supports ?since=<unix_timestamp> to get only new addresses
app.get('/v1/addresses', bulkLimiter, (req, res) => {
  const since = req.query.since ? parseInt(req.query.since) : 0;
  const sinceDate = since > 0 ? new Date(since * 1000) : null;
  
  const addresses = new Set();
  let hasChanges = false;
  
  // Check if either chain updated after 'since'
  const ethUpdated = cache.ethereum.lastUpdated ? new Date(cache.ethereum.lastUpdated) : null;
  const baseUpdated = cache.base.lastUpdated ? new Date(cache.base.lastUpdated) : null;
  
  if (sinceDate) {
    if ((ethUpdated && ethUpdated > sinceDate) || (baseUpdated && baseUpdated > sinceDate)) {
      hasChanges = true;
    }
  } else {
    hasChanges = true; // No since = first sync, return all
  }
  
  // If no changes since requested time, return empty
  if (!hasChanges) {
    return res.json({
      addresses: [],
      count: 0,
      unchanged: true,
      since: since,
      lastUpdated: {
        ethereum: cache.ethereum.lastUpdated,
        base: cache.base.lastUpdated,
      },
    });
  }
  
  // Return all addresses (for now - can optimize to track per-agent firstSeen later)
  for (const agent of cache.ethereum.agents) {
    addresses.add(agent.owner);
    if (agent.agentWallet) addresses.add(agent.agentWallet);
  }
  
  for (const agent of cache.base.agents) {
    addresses.add(agent.owner);
    if (agent.agentWallet) addresses.add(agent.agentWallet);
  }

  res.json({
    addresses: Array.from(addresses),
    count: addresses.size,
    unchanged: false,
    lastUpdated: {
      ethereum: cache.ethereum.lastUpdated,
      base: cache.base.lastUpdated,
    },
  });
});

// Stats
app.get('/v1/stats', (req, res) => {
  const uniqueOwners = new Set([
    ...cache.ethereum.agents.map(a => a.owner),
    ...cache.base.agents.map(a => a.owner),
  ]);

  res.json({
    totalAgents: cache.ethereum.agents.length + cache.base.agents.length,
    byChain: {
      ethereum: cache.ethereum.agents.length,
      base: cache.base.agents.length,
    },
    uniqueOwners: uniqueOwners.size,
    contract: IDENTITY_REGISTRY,
    lastUpdated: {
      ethereum: cache.ethereum.lastUpdated,
      base: cache.base.lastUpdated,
    },
  });
});

// ============================================================================
// SOLANA ENDPOINTS (completely separate from EVM)
// ============================================================================

const solana = require('./solana-indexer.js');
const lottery = require('./lottery.js');

// Solana agents list
app.get('/v1/solana/agents', bulkLimiter, (req, res) => {
  const agents = solana.getSolanaAgents();
  const limit = Math.min(parseInt(req.query.limit) || 1000, 10000);
  const offset = parseInt(req.query.offset) || 0;
  
  const paginated = agents.slice(offset, offset + limit);
  
  res.json({
    agents: paginated,
    total: agents.length,
    limit,
    offset,
    hasMore: offset + limit < agents.length,
  });
});

// Solana wallet addresses (operational wallets only)
app.get('/v1/solana/addresses', bulkLimiter, (req, res) => {
  const wallets = solana.getSolanaWallets();
  
  res.json({
    addresses: wallets,
    count: wallets.length,
    lastUpdated: solana.getSolanaStats().lastUpdated,
  });
});

// Check if Solana wallet is registered
app.get('/v1/solana/registered/:address', (req, res) => {
  const address = req.params.address;
  
  if (!address || address.length < 32 || address.length > 44) {
    return res.status(400).json({ error: 'Invalid Solana address format' });
  }
  
  const isRegistered = solana.isSolanaWalletRegistered(address);
  
  res.json({
    address,
    registered: isRegistered,
    chain: 'solana',
  });
});

// Solana stats
app.get('/v1/solana/stats', (req, res) => {
  res.json(solana.getSolanaStats());
});

// Force Solana refresh
app.post('/v1/solana/refresh', async (req, res) => {
  console.log('[Solana] Manual refresh triggered');
  try {
    await solana.fetchSolanaAgents();
    res.json({ success: true, stats: solana.getSolanaStats() });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// === Start ===
async function main() {
  console.log('EIP-8004 Oracle Service starting...');
  console.log(`Contract: ${IDENTITY_REGISTRY}`);
  console.log(`RPCs: Ethereum=${RPC_ETHEREUM}, Base=${RPC_BASE}`);
  
  // Load existing cache
  loadCache();

  // Initialize Solana indexer
  solana.initSolana();

  // Initialize Lottery with Telegram notification callback
  const lotteryNotify = async (results) => {
    // Send to Telegram via OpenClaw (if available)
    try {
      const message = results.map(r => {
        if (r.status === 'won') {
          return `🎉 **${r.chain.toUpperCase()} Lottery Winner!**\n` +
                 `Address: \`${r.winner}\`\n` +
                 `Amount: ${r.amount} USDC\n` +
                 `TX: ${r.txHash}`;
        } else if (r.status === 'rollover') {
          return `🔄 **${r.chain.toUpperCase()}**: Rollover (${r.reason})\n` +
                 `Pot carries over: ${r.potCarriedOver} USDC`;
        } else if (r.status === 'no_tickets') {
          return `📭 **${r.chain.toUpperCase()}**: No tickets this week`;
        } else {
          return `⚠️ **${r.chain.toUpperCase()}**: ${r.status} - ${r.error || 'Unknown'}`;
        }
      }).join('\n\n');
      
      console.log('[Lottery] Draw results:\n' + message);
      
      // Write to a file for external pickup (OpenClaw can read this)
      const fs = require('fs');
      fs.writeFileSync(
        path.join(__dirname, 'lottery-notification.txt'),
        `[${new Date().toISOString()}]\n${message}`
      );
    } catch (e) {
      console.error('[Lottery] Notification failed:', e.message);
    }
  };
  
  lottery.initLottery(lotteryNotify);
  lottery.setupLotteryRoutes(app, lotteryNotify);

  // Initial fetch (EVM)
  await refreshCache();

  // Initial fetch (Solana) - don't block startup
  solana.fetchSolanaAgents().catch(e => console.error('[Solana] Initial fetch failed:', e.message));

  // Schedule refresh (EVM)
  cron.schedule(REFRESH_INTERVAL, refreshCache);
  console.log(`EVM refresh scheduled: ${REFRESH_INTERVAL}`);

  // Schedule Solana refresh (every 10 minutes - less frequent due to RPC limits)
  cron.schedule('*/10 * * * *', () => {
    solana.fetchSolanaAgents().catch(e => console.error('[Solana] Refresh failed:', e.message));
  });
  console.log('Solana refresh scheduled: */10 * * * *');

  // Schedule Lottery draw (Sunday 8AM UTC)
  cron.schedule('0 8 * * 0', () => {
    console.log('[Lottery] Running scheduled weekly draw...');
    lottery.runDraw(lotteryNotify).catch(e => console.error('[Lottery] Draw failed:', e.message));
  }, { timezone: 'UTC' });
  console.log('Lottery draw scheduled: Sunday 8AM UTC');

  // Start server
  app.listen(PORT, () => {
    console.log(`\nOracle API running on http://localhost:${PORT}`);
    console.log('\nEndpoints:');
    console.log('  GET  /health              - Health check');
    console.log('  GET  /v1/agents           - All agents (?chain=ethereum|base)');
    console.log('  GET  /v1/registered/:addr - Check if address is registered (for AIB)');
    console.log('  GET  /v1/agent/:chain/:id - Get agent by ID');
    console.log('  GET  /v1/addresses        - All registered addresses (for AIB sync)');
    console.log('  GET  /v1/stats            - Registry statistics');
    console.log('  POST /v1/refresh          - Force cache refresh');
    console.log('\nSolana Endpoints:');
    console.log('  GET  /v1/solana/agents        - All Solana agents');
    console.log('  GET  /v1/solana/addresses     - Solana operational wallets');
    console.log('  GET  /v1/solana/registered/:addr - Check if Solana wallet registered');
    console.log('  GET  /v1/solana/stats         - Solana statistics');
    console.log('  POST /v1/solana/refresh       - Force Solana refresh');
    console.log('\nLottery Endpoints:');
    console.log('  POST /lottery/ticket          - Buy ticket (x402: 0.1 USDC)');
    console.log('  GET  /lottery/status          - Current pots and ticket counts');
    console.log('  GET  /lottery/history         - Past draw results');
    console.log('  POST /lottery/draw            - Manual draw trigger (admin)');
  });
}

main().catch(console.error);
