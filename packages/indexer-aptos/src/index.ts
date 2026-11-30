import { ConfigError, RpcError, type IndexerAdapter, type RawTransfer, type Registry } from '@dex-wallet/core'
import { RestTransport } from '@dex-wallet/jsonrpc'

/**
 * Aptos indexer (GraphQL over the processed `fungible_asset_activities` table).
 * Gives per-transfer deposit history — and so reconcile coverage — for Aptos
 * fungible assets and APT, which the node REST API cannot list by recipient.
 * The sender is the owner of the matching Withdraw in the same transaction.
 */
export interface AptosIndexerOptions {
  registry: Registry
  /** Default: Aptos Labs mainnet indexer. */
  graphqlUrl?: string
  /** Node REST API, for transaction hashes by version. Default: Aptos Labs mainnet. */
  nodeUrl?: string
  apiKey?: string
  networkId?: string
  fetch?: typeof fetch
}

interface Activity { transaction_version: number; event_index: number; amount: number | string; asset_type: string; owner_address: string; transaction_timestamp: string }

const DEPOSIT = '0x1::fungible_asset::Deposit'
const WITHDRAW = '0x1::fungible_asset::Withdraw'
const long = (a: string) => '0x' + a.replace(/^0x/, '').toLowerCase().padStart(64, '0')

export function aptosIndexer(o: AptosIndexerOptions): IndexerAdapter {
  const networkId = o.networkId ?? 'aptos'
  const headers = o.apiKey ? { authorization: `Bearer ${o.apiKey}` } : undefined
  const gql = new RestTransport({ urls: [o.graphqlUrl ?? 'https://api.mainnet.aptoslabs.com/v1/graphql'], ...(headers ? { headers } : {}), ...(o.fetch ? { fetch: o.fetch } : {}) })
  const node = new RestTransport({ urls: [o.nodeUrl ?? 'https://api.mainnet.aptoslabs.com/v1'], ...(headers ? { headers } : {}), ...(o.fetch ? { fetch: o.fetch } : {}) })
  // asset_type → registry asset. APT appears both as the legacy coin type and as the 0xa FA.
  const types = new Map<string, string>()
  for (const a of o.registry.assetsOf(networkId)) {
    if (a.kind === 'native') { types.set('0x1::aptos_coin::AptosCoin', a.id); types.set(long('0xa'), a.id) }
    else if (a.address) types.set(long(a.address), a.id)
  }
  const query = async <T>(q: string, variables: Record<string, unknown>): Promise<T> => {
    const r = await gql.post<{ data?: T; errors?: Array<{ message: string }> }>('', { query: q, variables })
    if (r.errors?.length) throw new RpcError(`aptos indexer: ${r.errors.map((e) => e.message).join('; ').slice(0, 300)}`)
    return r.data!
  }

  return {
    networkId,
    /** Cursor: the last transaction_version returned. `fromBlock` is a ledger version. */
    async getIncoming(p) {
      const want = new Set(p.assetIds ?? [...types.values()])
      const assetTypes = [...types].filter(([, id]) => want.has(id)).map(([t]) => t)
      if (!assetTypes.length) return { transfers: [] }
      const after = p.sinceCursor !== undefined ? Number(p.sinceCursor) : Number((p.fromBlock ?? 1n) - 1n)
      if (!Number.isSafeInteger(after)) throw new ConfigError('aptos indexer: version out of range')
      const owners = p.addresses.map(long)
      const { fungible_asset_activities: deps } = await query<{ fungible_asset_activities: Activity[] }>(
        `query($owners: [String!], $types: [String!], $after: bigint, $limit: Int) {
          fungible_asset_activities(where: { owner_address: { _in: $owners }, asset_type: { _in: $types }, type: { _eq: "${DEPOSIT}" },
            is_transaction_success: { _eq: true }, transaction_version: { _gt: $after } }, order_by: { transaction_version: asc }, limit: $limit) {
            transaction_version event_index amount asset_type owner_address transaction_timestamp } }`,
        { owners, types: assetTypes, after, limit: Math.min(p.limit ?? 500, 1000) },
      )
      if (!deps.length) return { transfers: [] }
      const versions = [...new Set(deps.map((d) => d.transaction_version))]
      const { fungible_asset_activities: wds } = await query<{ fungible_asset_activities: Activity[] }>(
        `query($versions: [bigint!]) { fungible_asset_activities(where: { transaction_version: { _in: $versions }, type: { _eq: "${WITHDRAW}" } }) {
          transaction_version event_index amount asset_type owner_address transaction_timestamp } }`,
        { versions },
      )
      // Reconcile keys credits on the transaction HASH (what a sweep returns), so resolve hashes by version.
      const hashes = new Map<number, string>()
      for (const v of versions) hashes.set(v, (await node.get<{ hash: string }>(`/transactions/by_version/${v}`)).hash)
      const transfers: RawTransfer[] = deps.map((d) => {
        const w = wds.find((x) => x.transaction_version === d.transaction_version && x.asset_type === d.asset_type)
        return {
          networkId, assetId: types.get(d.asset_type)!, from: w ? long(w.owner_address) : 'unknown', to: long(d.owner_address),
          amount: BigInt(d.amount), txHash: hashes.get(d.transaction_version)!, eventIndex: d.event_index,
          blockNumber: BigInt(d.transaction_version), timestamp: Math.floor(Date.parse(d.transaction_timestamp + 'Z') / 1000),
        }
      })
      return { transfers, nextCursor: String(versions[versions.length - 1]) }
    },
  }
}
