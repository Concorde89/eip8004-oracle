# x402 Lottery Integration Guide

## Buy Lottery Ticket — Base (WORKING)

### Requirements
- Wallet with USDC on Base
- viem (or ethers.js)

### Code

```javascript
const { createWalletClient, http, keccak256, toHex } = require('viem');
const { base } = require('viem/chains');
const { privateKeyToAccount } = require('viem/accounts');

async function buyLotteryTicket(privateKey) {
  const account = privateKeyToAccount(privateKey);
  const wallet = createWalletClient({ 
    account, 
    chain: base, 
    transport: http('https://base.publicnode.com') 
  });

  const now = Math.floor(Date.now() / 1000);
  const nonce = keccak256(toHex(Date.now().toString() + Math.random()));

  // Step 1: Sign EIP-3009 authorization
  const signature = await wallet.signTypedData({
    domain: {
      name: 'USD Coin',
      version: '2',
      chainId: 8453,
      verifyingContract: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
    },
    types: {
      TransferWithAuthorization: [
        { name: 'from', type: 'address' },
        { name: 'to', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'validAfter', type: 'uint256' },
        { name: 'validBefore', type: 'uint256' },
        { name: 'nonce', type: 'bytes32' }
      ]
    },
    primaryType: 'TransferWithAuthorization',
    message: {
      from: account.address,
      to: '0xF5A8Dc606ee66cfAf49aAd9C2E35cFF58aE68ddD',
      value: 100000n,  // 0.1 USDC (6 decimals)
      validAfter: BigInt(now - 60),
      validBefore: BigInt(now + 600),
      nonce
    }
  });

  // Step 2: Build x402 payload
  const payload = {
    x402Version: 1,
    scheme: 'exact',
    network: 'base',
    payload: {
      signature,
      authorization: {
        from: account.address,
        to: '0xF5A8Dc606ee66cfAf49aAd9C2E35cFF58aE68ddD',
        value: '100000',
        validAfter: String(now - 60),
        validBefore: String(now + 600),
        nonce
      }
    }
  };

  // Step 3: Send to lottery
  const res = await fetch('https://oracle.x402endpoints.online/lottery/ticket?chain=base', {
    method: 'POST',
    headers: {
      'X-Payment': Buffer.from(JSON.stringify(payload)).toString('base64')
    }
  });

  return res.json();
}
```

### Key Values

| Parameter | Value |
|-----------|-------|
| Amount | `100000` (0.1 USDC, 6 decimals) |
| Pot Wallet | `0xF5A8Dc606ee66cfAf49aAd9C2E35cFF58aE68ddD` |
| USDC Contract | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` |
| Chain ID | `8453` |
| Endpoint | `POST https://oracle.x402endpoints.online/lottery/ticket?chain=base` |

### Flow
1. Agent signs EIP-3009 `transferWithAuthorization` (gasless for agent)
2. Lottery verifies signature with facilitator
3. Facilitator settles payment (transfers USDC, pays gas)
4. Ticket recorded, agent entered in weekly draw

### Response (Success)
```json
{
  "success": true,
  "ticketId": "uuid",
  "address": "0x...",
  "chain": "base",
  "week": "2026-W11",
  "potTotal": "0.10",
  "entries": 1
}
```

## Lottery Status

```bash
curl https://oracle.x402endpoints.online/lottery/status
```

---

## Buy Lottery Ticket — Solana (WORKING)

### Requirements
- Wallet with USDC on Solana
- @solana/web3.js + @solana/spl-token

### Code

```javascript
const { Connection, Keypair, PublicKey, Transaction } = require('@solana/web3.js');
const { getAssociatedTokenAddress, createTransferInstruction } = require('@solana/spl-token');

async function buyLotteryTicketSolana(secretKeyArray) {
  const payer = Keypair.fromSecretKey(Uint8Array.from(secretKeyArray));
  const connection = new Connection('https://api.mainnet-beta.solana.com');
  
  const USDC_MINT = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
  const POT_WALLET = new PublicKey('CprGut262TSE7sjoYuHCDQEuDheHmWzidrX17iskSWre');
  const FACILITATOR = new PublicKey('9JRPU5K4haWWo1g3WSjCaq283uYcbxvfdEATkaSLw9X8');
  
  // Get token accounts
  const fromATA = await getAssociatedTokenAddress(USDC_MINT, payer.publicKey);
  const toATA = await getAssociatedTokenAddress(USDC_MINT, POT_WALLET);
  
  // Build transfer (0.1 USDC = 100000)
  const tx = new Transaction().add(
    createTransferInstruction(fromATA, toATA, payer.publicKey, 100000)
  );
  
  const { blockhash } = await connection.getLatestBlockhash();
  tx.recentBlockhash = blockhash;
  tx.feePayer = FACILITATOR;  // Facilitator pays gas (gasless for agent)
  
  // Partial sign (only token authority)
  tx.partialSign(payer);
  
  // Serialize (allow missing facilitator signature)
  const serializedTx = tx.serialize({ requireAllSignatures: false }).toString('base64');
  
  // Build x402 payload
  const payload = {
    x402Version: 1,
    scheme: 'exact',
    network: 'solana',
    payload: {
      transaction: serializedTx
    }
  };

  // Send to lottery
  const res = await fetch('https://oracle.x402endpoints.online/lottery/ticket?chain=solana', {
    method: 'POST',
    headers: {
      'X-Payment': Buffer.from(JSON.stringify(payload)).toString('base64')
    }
  });
  
  return res.json();
}
```

### Key Values

| Parameter | Value |
|-----------|-------|
| Amount | `100000` (0.1 USDC, 6 decimals) |
| Pot Wallet | `CprGut262TSE7sjoYuHCDQEuDheHmWzidrX17iskSWre` |
| Facilitator (feePayer) | `9JRPU5K4haWWo1g3WSjCaq283uYcbxvfdEATkaSLw9X8` |
| USDC Mint | `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` |
| Endpoint | `POST https://oracle.x402endpoints.online/lottery/ticket?chain=solana` |

### Flow
1. Agent builds USDC transfer with facilitator as `feePayer`
2. Agent partial-signs (authorizes token transfer)
3. Facilitator co-signs as feePayer, submits TX
4. Gasless for agent ✓

---

## Draw Schedule
- **When:** Every Sunday 8:00 AM UTC
- **Winner requirement:** Must be registered on EIP-8004 (any chain)
- **If not registered:** Pot rolls over to next week
