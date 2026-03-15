/**
 * x402 Lottery Module
 * 
 * Weekly lottery with 0.1 USDC tickets paid via x402 protocol.
 * Winners must be EIP-8004 registered on any monitored chain.
 * Separate pots per chain (Base, Solana).
 * Draw: Sunday 8AM UTC
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createPublicClient, createWalletClient, http, parseAbi, formatUnits, parseUnits } = require('viem');
const { base } = require('viem/chains');
const { privateKeyToAccount } = require('viem/accounts');
const { Connection, Keypair, PublicKey, Transaction, SystemProgram } = require('@solana/web3.js');
const { getAssociatedTokenAddress, createTransferInstruction, TOKEN_PROGRAM_ID } = require('@solana/spl-token');

// === Configuration ===
const LOTTERY_FILE = path.join(__dirname, 'lottery.json');
const TICKET_PRICE_USDC = '0.1'; // USDC (human readable)
const TICKET_PRICE_UNITS = '100000'; // USDC smallest units (6 decimals)
const FACILITATOR_URL = 'https://facilitator.x402endpoints.online';

// Pot wallets (receive payments, pay winners)
const POT_WALLET_BASE = '0xF5A8Dc606ee66cfAf49aAd9C2E35cFF58aE68ddD';
const POT_WALLET_SOLANA = 'CprGut262TSE7sjoYuHCDQEuDheHmWzidrX17iskSWre';

// USDC addresses
const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const USDC_SOLANA = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

// Private keys (loaded from env)
const BASE_PRIVATE_KEY = process.env.PRIVATE_KEY || process.env.BASE_PRIVATE_KEY;
const SOLANA_KEYPAIR_PATH = process.env.SOLANA_KEYPAIR || './solana-lottery.json';

// RPC endpoints
const RPC_BASE = process.env.RPC_BASE || 'https://base.publicnode.com';
const RPC_SOLANA = process.env.RPC_SOLANA || 'https://api.mainnet-beta.solana.com';

// USDC ABI (for transfers)
const USDC_ABI = parseAbi([
  'function transfer(address to, uint256 amount) returns (bool)',
  'function balanceOf(address account) view returns (uint256)',
]);

// === State ===
let lotteryState = {
  tickets: {
    base: [],    // { id, address, timestamp, week, txHash }
    solana: [],
  },
  pots: {
    base: '0',      // Accumulated from tickets (not current wallet balance)
    solana: '0',
  },
  draws: [],        // { week, chain, winner, amount, status, timestamp }
  currentWeek: null,
  startBalance: {   // Balance at lottery start (excluded from pot)
    base: null,
    solana: null,
  },
};

// === Helpers ===
function getWeekString(date = new Date()) {
  const d = new Date(date);
  d.setUTCHours(0, 0, 0, 0);
  // Get ISO week
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

function loadState() {
  try {
    if (fs.existsSync(LOTTERY_FILE)) {
      const data = JSON.parse(fs.readFileSync(LOTTERY_FILE, 'utf-8'));
      lotteryState = { ...lotteryState, ...data };
      console.log(`[Lottery] Loaded state: Base ${lotteryState.tickets.base.length} tickets, Solana ${lotteryState.tickets.solana.length} tickets`);
    }
  } catch (e) {
    console.log('[Lottery] No state file, starting fresh');
  }
}

function saveState() {
  try {
    fs.writeFileSync(LOTTERY_FILE, JSON.stringify(lotteryState, null, 2));
  } catch (e) {
    console.error('[Lottery] Failed to save state:', e.message);
  }
}

// === x402 Payment Verification ===
async function verifyX402Payment(paymentHeader, chain) {
  try {
    const payTo = chain === 'base' ? POT_WALLET_BASE : POT_WALLET_SOLANA;
    const network = chain === 'base' ? 'base' : 'solana';
    
    // Decode base64 payment header to get x402 payload
    let paymentPayload;
    try {
      paymentPayload = JSON.parse(Buffer.from(paymentHeader, 'base64').toString('utf-8'));
    } catch (e) {
      // Try as raw JSON
      paymentPayload = typeof paymentHeader === 'string' ? JSON.parse(paymentHeader) : paymentHeader;
    }
    
    console.log('[Lottery] Verifying payment:', JSON.stringify(paymentPayload).slice(0, 200));
    
    // Build v2 facilitator request with paymentPayload and paymentRequirements
    const verifyRequest = {
      x402Version: paymentPayload.x402Version || 1,
      paymentPayload,
      paymentRequirements: {
        scheme: 'exact',
        network,
        maxAmountRequired: TICKET_PRICE_UNITS,
        amount: TICKET_PRICE_UNITS,
        resource: '/lottery/ticket',
        description: 'Lottery ticket purchase',
        mimeType: 'application/json',
        payTo,
        maxTimeoutSeconds: 600,
        asset: chain === 'base' ? USDC_BASE : USDC_SOLANA,
      },
    };
    
    const response = await fetch(`${FACILITATOR_URL}/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(verifyRequest),
    });

    const result = await response.json();
    console.log('[Lottery] Facilitator response:', JSON.stringify(result));
    
    // Extract payer from payload (EVM vs Solana format)
    const payer = paymentPayload.payload?.authorization?.from || 
                  paymentPayload.from ||
                  result.payer;
    
    return {
      valid: result.isValid === true,
      payer,
      amount: TICKET_PRICE_UNITS,
      error: result.invalidReason || result.error || result.reason,
    };
  } catch (e) {
    console.error('[Lottery] Verification error:', e.message);
    return { valid: false, error: e.message };
  }
}

// === x402 Payment Settlement ===
async function settleX402Payment(paymentHeader, chain) {
  try {
    const payTo = chain === 'base' ? POT_WALLET_BASE : POT_WALLET_SOLANA;
    const network = chain === 'base' ? 'base' : 'solana';
    
    // Decode base64 payment header to get x402 payload
    let paymentPayload;
    try {
      paymentPayload = JSON.parse(Buffer.from(paymentHeader, 'base64').toString('utf-8'));
    } catch (e) {
      paymentPayload = typeof paymentHeader === 'string' ? JSON.parse(paymentHeader) : paymentHeader;
    }
    
    // Build settle request
    const settleRequest = {
      x402Version: paymentPayload.x402Version || 1,
      paymentPayload,
      paymentRequirements: {
        scheme: 'exact',
        network,
        maxAmountRequired: TICKET_PRICE_UNITS,
        amount: TICKET_PRICE_UNITS,
        resource: '/lottery/ticket',
        description: 'Lottery ticket purchase',
        mimeType: 'application/json',
        payTo,
        maxTimeoutSeconds: 600,
        asset: chain === 'base' ? USDC_BASE : USDC_SOLANA,
      },
    };
    
    console.log('[Lottery] Settling payment...');
    
    const response = await fetch(`${FACILITATOR_URL}/settle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(settleRequest),
    });

    const result = await response.json();
    console.log('[Lottery] Settlement response:', JSON.stringify(result));
    
    return {
      success: result.success === true,
      txHash: result.transaction,
      error: result.errorReason,
    };
  } catch (e) {
    console.error('[Lottery] Settlement error:', e.message);
    return { success: false, error: e.message };
  }
}

// === Ticket Purchase ===
async function buyTicket(paymentHeader, chain) {
  // Step 1: Verify payment
  const verification = await verifyX402Payment(paymentHeader, chain);
  
  if (!verification.valid) {
    return {
      success: false,
      error: 'Payment verification failed',
      reason: verification.error,
    };
  }

  // Step 2: Settle payment (actually transfer USDC)
  const settlement = await settleX402Payment(paymentHeader, chain);
  
  if (!settlement.success) {
    return {
      success: false,
      error: 'Payment settlement failed',
      reason: settlement.error,
    };
  }

  const week = getWeekString();
  const ticketId = crypto.randomUUID();
  
  const ticket = {
    id: ticketId,
    address: verification.payer,
    chain,
    timestamp: new Date().toISOString(),
    week,
    amount: verification.amount || TICKET_PRICE_USDC,
    txHash: settlement.txHash,
  };

  // Add to state
  lotteryState.tickets[chain].push(ticket);
  lotteryState.pots[chain] = (
    parseFloat(lotteryState.pots[chain]) + parseFloat(TICKET_PRICE_USDC)
  ).toFixed(2);
  lotteryState.currentWeek = week;
  
  saveState();

  const chainTickets = lotteryState.tickets[chain].filter(t => t.week === week);
  
  return {
    success: true,
    ticketId,
    address: verification.payer,
    chain,
    week,
    potTotal: lotteryState.pots[chain],
    entries: chainTickets.length,
    nextDraw: getNextDrawTime(),
  };
}

// === Get Status ===
function getStatus() {
  const week = getWeekString();
  
  return {
    currentWeek: week,
    pots: {
      base: lotteryState.pots.base,
      solana: lotteryState.pots.solana,
    },
    tickets: {
      base: lotteryState.tickets.base.filter(t => t.week === week).length,
      solana: lotteryState.tickets.solana.filter(t => t.week === week).length,
    },
    ticketPrice: TICKET_PRICE_USDC,
    currency: 'USDC',
    nextDraw: getNextDrawTime(),
    payTo: {
      base: POT_WALLET_BASE,
      solana: POT_WALLET_SOLANA,
    },
  };
}

// === Get History ===
function getHistory(limit = 10) {
  return {
    draws: lotteryState.draws.slice(-limit).reverse(),
    total: lotteryState.draws.length,
  };
}

// === Next Draw Time ===
function getNextDrawTime() {
  const now = new Date();
  const dayOfWeek = now.getUTCDay();
  const hour = now.getUTCHours();
  
  let daysUntilSunday = (7 - dayOfWeek) % 7;
  if (daysUntilSunday === 0 && hour >= 8) {
    daysUntilSunday = 7; // Next Sunday
  }
  
  const nextDraw = new Date(now);
  nextDraw.setUTCDate(now.getUTCDate() + daysUntilSunday);
  nextDraw.setUTCHours(8, 0, 0, 0);
  
  return nextDraw.toISOString();
}

// === Check Registration (uses oracle endpoints) ===
async function isAddressRegistered(address, chain) {
  try {
    // Check EVM chains (Base + Ethereum)
    if (chain === 'base' || address.startsWith('0x')) {
      const response = await fetch(`http://localhost:8004/v1/registered/${address}`);
      const data = await response.json();
      if (data.registered) return true;
    }
    
    // Check Solana
    if (chain === 'solana' || !address.startsWith('0x')) {
      const response = await fetch(`http://localhost:8004/v1/solana/registered/${address}`);
      const data = await response.json();
      if (data.registered) return true;
    }
    
    return false;
  } catch (e) {
    console.error('[Lottery] Registration check failed:', e.message);
    return false;
  }
}

// === Transfer USDC ===
async function transferUSDC(chain, toAddress, amount) {
  try {
    if (chain === 'base') {
      return await transferUSDCBase(toAddress, amount);
    } else {
      return await transferUSDCSolana(toAddress, amount);
    }
  } catch (e) {
    console.error(`[Lottery] Transfer failed:`, e.message);
    return { success: false, error: e.message };
  }
}

async function transferUSDCBase(toAddress, amount) {
  if (!BASE_PRIVATE_KEY) {
    throw new Error('BASE_PRIVATE_KEY not set');
  }
  
  const account = privateKeyToAccount(BASE_PRIVATE_KEY);
  
  const walletClient = createWalletClient({
    account,
    chain: base,
    transport: http(RPC_BASE),
  });
  
  const publicClient = createPublicClient({
    chain: base,
    transport: http(RPC_BASE),
  });
  
  const amountWei = parseUnits(amount, 6); // USDC has 6 decimals
  
  const hash = await walletClient.writeContract({
    address: USDC_BASE,
    abi: USDC_ABI,
    functionName: 'transfer',
    args: [toAddress, amountWei],
  });
  
  // Wait for confirmation
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  
  return {
    success: true,
    txHash: hash,
    blockNumber: receipt.blockNumber,
  };
}

async function transferUSDCSolana(toAddress, amount) {
  if (!fs.existsSync(SOLANA_KEYPAIR_PATH)) {
    throw new Error('Solana keypair not found');
  }
  
  const keypairData = JSON.parse(fs.readFileSync(SOLANA_KEYPAIR_PATH));
  const payer = Keypair.fromSecretKey(Uint8Array.from(keypairData));
  
  const connection = new Connection(RPC_SOLANA, 'confirmed');
  const usdcMint = new PublicKey(USDC_SOLANA);
  const recipient = new PublicKey(toAddress);
  
  // Get token accounts
  const fromATA = await getAssociatedTokenAddress(usdcMint, payer.publicKey);
  const toATA = await getAssociatedTokenAddress(usdcMint, recipient);
  
  // Amount in smallest units (6 decimals)
  const amountLamports = Math.floor(parseFloat(amount) * 1_000_000);
  
  const tx = new Transaction().add(
    createTransferInstruction(
      fromATA,
      toATA,
      payer.publicKey,
      amountLamports,
      [],
      TOKEN_PROGRAM_ID
    )
  );
  
  const { blockhash } = await connection.getLatestBlockhash();
  tx.recentBlockhash = blockhash;
  tx.feePayer = payer.publicKey;
  
  const signature = await connection.sendTransaction(tx, [payer]);
  await connection.confirmTransaction(signature);
  
  return {
    success: true,
    txHash: signature,
  };
}

// === Weekly Draw ===
async function runDraw(notifyCallback) {
  const week = getWeekString();
  console.log(`[Lottery] Running draw for ${week}...`);
  
  const results = [];
  
  for (const chain of ['base', 'solana']) {
    const tickets = lotteryState.tickets[chain].filter(t => t.week === week);
    const potAmount = lotteryState.pots[chain];
    
    if (tickets.length === 0 || parseFloat(potAmount) === 0) {
      console.log(`[Lottery] ${chain}: No tickets this week`);
      results.push({ chain, status: 'no_tickets' });
      continue;
    }
    
    console.log(`[Lottery] ${chain}: ${tickets.length} tickets, pot ${potAmount} USDC`);
    
    // Random selection
    const randomIndex = crypto.randomInt(tickets.length);
    const winningTicket = tickets[randomIndex];
    
    console.log(`[Lottery] ${chain}: Selected ${winningTicket.address}`);
    
    // Check registration
    const isRegistered = await isAddressRegistered(winningTicket.address, chain);
    
    if (!isRegistered) {
      console.log(`[Lottery] ${chain}: Winner not registered, rolling over`);
      
      lotteryState.draws.push({
        week,
        chain,
        selectedAddress: winningTicket.address,
        winner: null,
        amount: potAmount,
        status: 'rollover',
        reason: 'not_registered',
        timestamp: new Date().toISOString(),
      });
      
      results.push({
        chain,
        status: 'rollover',
        reason: 'Winner not EIP-8004 registered',
        potCarriedOver: potAmount,
      });
      
      // Clear tickets but keep pot for next week
      lotteryState.tickets[chain] = lotteryState.tickets[chain].filter(t => t.week !== week);
      saveState();
      continue;
    }
    
    // Winner is registered - transfer pot
    console.log(`[Lottery] ${chain}: Transferring ${potAmount} USDC to ${winningTicket.address}`);
    
    const transfer = await transferUSDC(chain, winningTicket.address, potAmount);
    
    if (transfer.success) {
      lotteryState.draws.push({
        week,
        chain,
        winner: winningTicket.address,
        amount: potAmount,
        status: 'won',
        txHash: transfer.txHash,
        timestamp: new Date().toISOString(),
      });
      
      results.push({
        chain,
        status: 'won',
        winner: winningTicket.address,
        amount: potAmount,
        txHash: transfer.txHash,
      });
      
      // Reset pot and clear tickets
      lotteryState.pots[chain] = '0';
      lotteryState.tickets[chain] = lotteryState.tickets[chain].filter(t => t.week !== week);
    } else {
      console.error(`[Lottery] ${chain}: Transfer failed:`, transfer.error);
      
      lotteryState.draws.push({
        week,
        chain,
        winner: winningTicket.address,
        amount: potAmount,
        status: 'transfer_failed',
        error: transfer.error,
        timestamp: new Date().toISOString(),
      });
      
      results.push({
        chain,
        status: 'transfer_failed',
        winner: winningTicket.address,
        amount: potAmount,
        error: transfer.error,
      });
    }
    
    saveState();
  }
  
  // Notify via callback
  if (notifyCallback) {
    await notifyCallback(results);
  }
  
  return results;
}

// === Express Routes Setup ===
function setupLotteryRoutes(app, notifyCallback) {
  // Buy ticket
  app.post('/lottery/ticket', async (req, res) => {
    const paymentHeader = req.headers['x-payment'] || req.headers['x402-payment'];
    const chain = req.body?.chain || req.query.chain;
    
    if (!chain || !['base', 'solana'].includes(chain)) {
      return res.status(400).json({
        error: 'Invalid chain',
        message: 'Specify chain=base or chain=solana',
      });
    }
    
    if (!paymentHeader) {
      // Return 402 with payment requirements
      const payTo = chain === 'base' ? POT_WALLET_BASE : POT_WALLET_SOLANA;
      const network = chain === 'base' ? 'base' : 'solana';
      
      return res.status(402).json({
        error: 'Payment required',
        x402: {
          version: '1',
          scheme: 'exact',
          network,
          maxAmountRequired: TICKET_PRICE_UNITS,
          resource: '/lottery/ticket',
          payTo,
          description: `Lottery ticket for week ${getWeekString()}`,
        },
      });
    }
    
    const result = await buyTicket(paymentHeader, chain);
    
    if (result.success) {
      res.json(result);
    } else {
      res.status(400).json(result);
    }
  });
  
  // Get status
  app.get('/lottery/status', (req, res) => {
    res.json(getStatus());
  });
  
  // Get history
  app.get('/lottery/history', (req, res) => {
    const limit = Math.min(parseInt(req.query.limit) || 10, 100);
    res.json(getHistory(limit));
  });
  
  // Manual draw trigger (admin)
  app.post('/lottery/draw', async (req, res) => {
    const results = await runDraw(notifyCallback);
    res.json({ success: true, results });
  });
  
  console.log('[Lottery] Routes registered');
}

// === Initialize ===
function initLottery(notifyCallback) {
  loadState();
  
  // Store notify callback for cron job
  module.exports.notifyCallback = notifyCallback;
  
  console.log('[Lottery] Initialized');
  console.log(`[Lottery] Ticket price: ${TICKET_PRICE_USDC} USDC`);
  console.log(`[Lottery] Pot wallets: Base=${POT_WALLET_BASE}, Solana=${POT_WALLET_SOLANA}`);
  console.log(`[Lottery] Next draw: ${getNextDrawTime()}`);
}

module.exports = {
  initLottery,
  setupLotteryRoutes,
  runDraw,
  getStatus,
  getHistory,
  buyTicket,
  TICKET_PRICE_USDC,
  TICKET_PRICE_UNITS,
  POT_WALLET_BASE,
  POT_WALLET_SOLANA,
};
