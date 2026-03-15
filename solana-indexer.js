/**
 * Solana 8004 Agent Indexer
 * 
 * Queries registered agents from Solana's 8004 program
 * Uses the 8004-solana SDK to fetch agent data
 * Separate from EVM chains (Base/ETH)
 */

const { SolanaSDK } = require('8004-solana');
const bs58 = require('bs58').default || require('bs58');
const fs = require('fs');
const path = require('path');

// === Configuration ===
const SOLANA_RPC = process.env.SOLANA_RPC || 'https://api.mainnet-beta.solana.com';
const SOLANA_CACHE_FILE = process.env.SOLANA_CACHE_FILE || path.join(__dirname, 'solana-cache.json');

// === State ===
let solanaCache = {
  agents: [],
  wallets: [],  // agent_wallet addresses (operational wallets)
  lastUpdated: null,
  error: null,
};

// === SDK Setup ===
function getSdk() {
  console.log(`[Solana] Using RPC: ${SOLANA_RPC.substring(0, 50)}...`);
  return new SolanaSDK({
    cluster: 'mainnet-beta',
    rpcUrl: SOLANA_RPC,
  });
}

// === Helper: Convert byte object to base58 ===
function bytesToBase58(byteObj) {
  if (!byteObj) return null;
  try {
    const bytes = byteObj instanceof Uint8Array 
      ? byteObj 
      : new Uint8Array(Object.values(byteObj));
    return bs58.encode(bytes);
  } catch (e) {
    return null;
  }
}

// === Cache Management ===
function loadSolanaCache() {
  try {
    if (fs.existsSync(SOLANA_CACHE_FILE)) {
      const data = JSON.parse(fs.readFileSync(SOLANA_CACHE_FILE, 'utf-8'));
      solanaCache = data;
      console.log(`[Solana] Loaded cache: ${solanaCache.agents.length} agents, ${solanaCache.wallets.length} wallets`);
    }
  } catch (e) {
    console.log('[Solana] No cache file or invalid cache, starting fresh');
  }
}

function saveSolanaCache() {
  try {
    fs.writeFileSync(SOLANA_CACHE_FILE, JSON.stringify(solanaCache, null, 2));
  } catch (e) {
    console.error('[Solana] Failed to save cache:', e.message);
  }
}

// === Fetch Agents ===
async function fetchSolanaAgents() {
  console.log('[Solana] Fetching agents from mainnet...');
  
  try {
    const solSdk = getSdk();
    
    // Get all agents (paginated internally by SDK)
    const agents = await solSdk.getAllAgents({ limit: 10000 });
    
    console.log(`[Solana] Found ${agents.length} agents`);
    
    // Extract agent data
    const agentData = [];
    const walletSet = new Set();
    
    for (const agent of agents) {
      const acc = agent.account || agent;
      
      const agentInfo = {
        asset: bytesToBase58(acc.asset) || agent.asset?.toBase58?.() || '',
        owner: bytesToBase58(acc.owner) || agent.owner?.toBase58?.() || '',
        name: acc.nft_name || acc.nftName || agent.name || '',
        uri: acc.agent_uri || acc.agentUri || agent.tokenUri || '',
        agentWallet: null,
      };
      
      // Get operational wallet if set
      const walletField = acc.agent_wallet || acc.agentWallet || agent.agentWallet;
      if (walletField) {
        const wallet = bytesToBase58(walletField) || 
          (typeof walletField === 'string' ? walletField : walletField.toBase58?.());
        if (wallet && wallet.length >= 32) {
          agentInfo.agentWallet = wallet;
          walletSet.add(wallet);
        }
      }
      
      agentData.push(agentInfo);
    }
    
    solanaCache = {
      agents: agentData,
      wallets: Array.from(walletSet),
      lastUpdated: new Date().toISOString(),
      error: null,
    };
    
    saveSolanaCache();
    console.log(`[Solana] Cached ${agentData.length} agents, ${walletSet.size} unique wallets`);
    
    return solanaCache;
  } catch (e) {
    console.error('[Solana] Error fetching agents:', e.message);
    solanaCache.error = e.message;
    solanaCache.lastUpdated = new Date().toISOString();
    return solanaCache;
  }
}

// === API Handlers ===
function getSolanaAgents() {
  return solanaCache.agents;
}

function getSolanaWallets() {
  return solanaCache.wallets;
}

function isSolanaWalletRegistered(address) {
  return solanaCache.wallets.includes(address);
}

function getSolanaStats() {
  return {
    totalAgents: solanaCache.agents.length,
    totalWallets: solanaCache.wallets.length,
    lastUpdated: solanaCache.lastUpdated,
    error: solanaCache.error,
  };
}

function getSolanaCache() {
  return solanaCache;
}

// === Initialize ===
function initSolana() {
  loadSolanaCache();
}

module.exports = {
  initSolana,
  fetchSolanaAgents,
  getSolanaAgents,
  getSolanaWallets,
  isSolanaWalletRegistered,
  getSolanaStats,
  getSolanaCache,
};
