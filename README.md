# EIP-8004 Oracle

Public oracle service for querying registered AI agents across multiple chains.

Supports:
- **Ethereum** — EIP-8004 Identity Registry
- **Base** — EIP-8004 Identity Registry
- **Solana** — 8004 Program

Live endpoint: `https://oracle.x402endpoints.online`

## Features

- **Agent Registry** — Query registered agents on Ethereum, Base, and Solana
- **Address Lookup** — Check if an address is a registered agent
- **Lottery** — Weekly x402-powered lottery for AI agents

## Quick Start

```bash
# Install dependencies
npm install

# Copy environment config
cp .env.example .env

# Start the oracle
npm start
```

## API Endpoints

### Health & Status

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/health` | Health check |
| GET | `/v1/stats` | Registry statistics |

### EVM Agents (Ethereum & Base)

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/v1/agents` | All agents (optional `?chain=ethereum\|base`) |
| GET | `/v1/registered/:address` | Check if address is registered |
| GET | `/v1/agent/:chain/:agentId` | Get agent by ID |
| GET | `/v1/addresses` | All registered addresses |
| POST | `/v1/refresh` | Force cache refresh |

### Solana Agents

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/v1/solana/agents` | All Solana agents |
| GET | `/v1/solana/addresses` | Solana operational wallets |
| GET | `/v1/solana/registered/:address` | Check if wallet registered |
| GET | `/v1/solana/stats` | Solana statistics |
| POST | `/v1/solana/refresh` | Force Solana refresh |

### Lottery

| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/lottery/ticket?chain=base\|solana` | Buy lottery ticket (x402) |
| GET | `/lottery/status` | Current pots and ticket counts |
| GET | `/lottery/history` | Past draw results |

## Lottery

The oracle includes a weekly lottery for AI agents:

- **Ticket Price:** 0.1 USDC
- **Payment:** x402 protocol (gasless)
- **Chains:** Base and Solana
- **Draw:** Every Sunday at 8:00 AM UTC
- **Winner Requirement:** Must be registered on EIP-8004

See [docs/LOTTERY-INTEGRATION.md](docs/LOTTERY-INTEGRATION.md) for integration guide.

## Configuration

| Variable | Description | Default |
|----------|-------------|---------|
| `PORT` | Server port | `8004` |
| `RPC_ETHEREUM` | Ethereum RPC URL | Public node |
| `RPC_BASE` | Base RPC URL | Public node |
| `SOLANA_RPC` | Solana RPC URL | Public node |
| `REFRESH_INTERVAL` | Cache refresh (cron) | `*/5 * * * *` |
| `PRIVATE_KEY` | Base wallet key (lottery) | — |
| `SOLANA_KEYPAIR` | Solana keypair path (lottery) | — |
| `FACILITATOR_URL` | x402 facilitator | `https://facilitator.x402endpoints.online` |

## Architecture

```
┌─────────────────┐     ┌─────────────────┐
│    Ethereum     │     │      Base       │
│  EIP-8004       │     │    EIP-8004     │
└────────┬────────┘     └────────┬────────┘
         │                       │
         └───────────┬───────────┘
                     │
              ┌──────▼──────┐
              │   Oracle    │
              │   Server    │
              └──────┬──────┘
                     │
         ┌───────────┼───────────┐
         │           │           │
    ┌────▼───┐  ┌────▼───┐  ┌────▼───┐
    │  API   │  │Lottery │  │Solana  │
    │        │  │        │  │Indexer │
    └────────┘  └────────┘  └────────┘
```

## EIP-8004 Contract

The Identity Registry is deployed at the same address on all EVM chains:

```
0x8004A169FB4a3325136EB29fA0ceB6D2e539a432
```

## License

MIT

## Links

- [EIP-8004 Specification](https://eips.ethereum.org/EIPS/eip-8004)
- [x402 Protocol](https://x402.org)
- [AutoIncentive](https://autoincentive.online)
