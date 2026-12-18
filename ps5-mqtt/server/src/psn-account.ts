import * as psnApi from "psn-api"
import createDebugger from "debug"
import { createErrorLogger } from "./util/error-logger"
import { PsnAuthStore } from "./psn-auth-store"
import { persistProvisionalPsnTokens } from "./redux/action-creators"
import type { Dispatch } from "./redux/types"

const debug = createDebugger("@ha:ps5:psn-api")
const logError = createErrorLogger()

export namespace PsnAccount {
  export interface AccountActivity {
    titleId: string
    titleImage: string
    titleName: string

    /**
     * Type of device the title was created for.
     *
     * @type {NormalizedDeviceType}
     */
    platform: NormalizedDeviceType

    /**
     * Type of device the title is being used on.
     *
     * @type {NormalizedDeviceType}
     */
    launchPlatform: NormalizedDeviceType
  }

  /**
   * What PSN last reported about the account itself, independent of any
   * console the add-on tracks locally.
   */
  export interface AccountPresence {
    online: boolean

    /** ISO timestamp, or null when PSN did not supply a usable one. */
    lastOnline: string | null

    /** Platform PSN reports for the account, e.g. "PS5", or null when absent. */
    platform: string | null

    /** Epoch millis of the successful poll this presence came from. */
    polledAt: number
  }

  export interface InstalledGame {
    titleId: string
    name: string
    platforms: string[]
    sizeBytes: number | null
    imageUrl: string | null
  }

  export interface InstalledConsoleGames {
    deviceName: string
    devicePlatform: string
    installedGames: InstalledGame[]
  }

  export interface InstalledGamesSnapshot {
    observedAt: string
    accountId: string
    consoles: InstalledConsoleGames[]
  }

  /**
   * Bootstraps a PSN account on app startup. Prefers previously persisted
   * OAuth tokens for this NPSSO (refreshing them if needed) so a still-valid
   * refresh token chain survives add-on restarts. Only falls back to a full
   * NPSSO exchange when there are no usable persisted tokens.
   *
   * This module never touches disk itself: it only computes account/token
   * state and (for the narrow pre-accountId bootstrap window, see getAccount)
   * dispatches it. The persist-psn-account saga is the only thing that
   * mirrors that state to psn-auth.json.
   */
  export async function exchangeNpssoForPsnAccount(
    npsso: string,
    username: string | undefined,
    dispatch: Dispatch,
  ): Promise<PsnAccount> {
    const stored = await PsnAuthStore.findByNpsso(npsso)

    if (stored !== undefined) {
      try {
        return await getAccountFromStoredAuthInfo(stored, npsso, username)
      } catch (e) {
        debug(
          `Persisted PSN tokens for '${username ?? stored.accountName ?? "unknown"}' could not be used, falling back to NPSSO.`,
        )
        logError(e)
      }
    }

    try {
      return await getAccount(npsso, username, dispatch)
    } catch (e) {
      logError(
        `Unable to authenticate with PSN for account '${username ?? "unknown"}'. ` +
          (stored !== undefined
            ? "Both the persisted PSN tokens and the configured NPSSO have expired. "
            : "The configured NPSSO has expired. ") +
          "Generate a new NPSSO token (https://ca.account.sony.com/api/v1/ssocookie) and update your configuration.",
      )
      throw e
    }
  }

  export async function updateAccount(
    account: PsnAccount,
  ): Promise<PsnAccount> {
    const authInfo = await getRefreshedAccountAuthInfo(account)

    const refreshedAccount: PsnAccount = {
      ...account,
      authInfo,
    }

    return withPolledPresence(refreshedAccount)
  }

  export async function fetchInstalledGames(
    account: PsnAccount,
  ): Promise<InstalledGamesSnapshot | undefined> {
    const authInfo = await getRefreshedAccountAuthInfo(account)
    return queryInstalledGames(account.accountId, authInfo.accessToken)
  }
}

export interface PsnAccount {
  accountName: string
  accountId: string

  npsso: string
  authInfo: PsnAccountAuthenticationInfo
  activity?: PsnAccount.AccountActivity

  /**
   * Last successfully polled account presence. Kept (not cleared) when a
   * later poll fails so the last known values stay available as stale data.
   */
  presence?: PsnAccount.AccountPresence

  /**
   * Whether the most recent presence poll succeeded. false means the account's
   * status is unknown, which is not the same as the account being offline.
   */
  presenceAvailable?: boolean
}

type NormalizedDeviceType = "PS4" | "PS5"

export interface PsnAccountAuthenticationInfo {
  refreshToken: string
  refreshTokenExpiration: number

  accessToken: string
  accessTokenExpiration: number
}

// Every field is treated as optional: PSN omits fields depending on privacy
// settings, platform and whether the account is currently online.
interface BasicPresenceResponse {
  basicPresence?: {
    availability?: "unavailable" | "availableToPlay"
    lastAvailableDate?: string
    primaryPlatformInfo?: {
      onlineStatus?: "offline" | "online"
      platform?: string
      lastOnlineDate?: string
    }
    lastOnlineDate?: string
    onlineStatus?: "offline" | "online"
    platform?: string
    gameTitleInfoList?: {
      format: "ps4" | "PS5"
      launchPlatform: "ps4" | "PS5"
      npTitleIconUrl?: string
      conceptIconUrl?: string
      npTitleId: string
      titleName: string
    }[]
  }
}

const PRESENCE_REQUEST_TIMEOUT_MS = 15_000
const GRAPHQL_REQUEST_TIMEOUT_MS = 30_000
const GRAPHQL_URL = "https://web.np.playstation.com/api/graphql/v1/op"
const APOLLO_CLIENT_NAME = "my-playstation"
const APOLLO_CLIENT_VERSION = "0.62.0-20260821140605-1-g30007c97"
const GET_USER_DEVICES_OP = "getUserDevices"
const GET_USER_DEVICES_HASH =
  "e19583f91ba05e86572d7dc6e4a0121a75d2bc23c9fa63c3c62d1eb815769756"
const PS4_PLACEHOLDER_DUID = "myself"

interface GraphQLInstalledGameRaw {
  titleId?: unknown
  name?: unknown
  targetPlatforms?: unknown
  installationSize?: { bytes?: unknown } | null
  media?: { url?: unknown } | null
}

interface GraphQLDeviceStorageRaw {
  duid?: unknown
  deviceName?: unknown
  devicePlatform?: unknown
  deviceStorageDetails?: {
    installedGames?: unknown
  } | null
}

interface GraphQLGetUserDevicesResponse {
  data?: {
    deviceStorageDetailsRetrieve?: unknown
  }
  errors?: unknown[]
}

async function getAccount(
  npsso: string,
  username: string | undefined,
  dispatch: Dispatch,
): Promise<PsnAccount> {
  const accessCode = await psnApi.exchangeNpssoForCode(npsso)

  const authorization = await psnApi.exchangeCodeForAccessToken(accessCode)
  const authInfo = convertAuthResponseToAuthInfo(authorization)

  // accountId isn't known yet, so the persist saga will store this under the
  // NPSSO's hash; this way a profile-fetch failure below doesn't strand the
  // freshly obtained tokens unpersisted.
  dispatch(persistProvisionalPsnTokens(npsso, authInfo, username))

  const { profile } = await psnApi.getProfileFromUserName(authorization, "me")

  const account: PsnAccount = {
    accountName: username ?? profile.onlineId,
    accountId: profile.accountId,
    npsso,
    authInfo,
  }

  return withPolledPresence(account)
}

async function getAccountFromStoredAuthInfo(
  stored: PsnAuthStore.StoredAccountAuthInfo,
  npsso: string,
  username?: string,
): Promise<PsnAccount> {
  if (Date.now() >= stored.authInfo.refreshTokenExpiration) {
    throw new Error("Persisted PSN refresh token has expired.")
  }

  const authResponse = await psnApi.exchangeRefreshTokenForAuthTokens(
    stored.authInfo.refreshToken,
  )
  const authInfo = convertAuthResponseToAuthInfo(authResponse)

  const { profile } = await psnApi.getProfileFromUserName(
    { accessToken: authInfo.accessToken },
    "me",
  )

  const account: PsnAccount = {
    accountName: username ?? stored.accountName ?? profile.onlineId,
    accountId: profile.accountId,
    npsso,
    authInfo,
  }

  return withPolledPresence(account)
}

async function withPolledPresence(account: PsnAccount): Promise<PsnAccount> {
  const { activity, presence } = await pollAccountPresence(account)

  return {
    ...account,
    activity,
    presence: presence ?? account.presence,
    presenceAvailable: presence !== undefined,
  }
}

/**
 * One request to PSN's cloud presence API supplies the activity, online
 * status, last-online date and platform, so none of it depends on the local
 * console being reachable or awake.
 *
 * presence is undefined whenever PSN did not give a trustworthy answer (network
 * error, HTTP error, malformed body or no online status). Callers must treat
 * that as "unknown", never as "offline".
 */
async function pollAccountPresence({
  accountId,
  authInfo,
}: PsnAccount): Promise<{
  activity: PsnAccount.AccountActivity | undefined
  presence: PsnAccount.AccountPresence | undefined
}> {
  try {
    const response = await fetch(
      `https://m.np.playstation.com/api/` +
        `userProfile/v1/internal/users/${accountId}/basicPresences?type=primary`,
      {
        method: "GET",
        headers: {
          Authorization: "Bearer " + authInfo.accessToken,
        },
        signal: AbortSignal.timeout(PRESENCE_REQUEST_TIMEOUT_MS),
      },
    )

    if (response.status >= 400 && response.status < 600) {
      debug(
        `Unable to retrieve PSN information. API response: "${response.status}:${response.statusText}"`,
      )
      return { activity: undefined, presence: undefined }
    }

    const { basicPresence } = (await response.json()) as BasicPresenceResponse

    return {
      activity: getActivity(basicPresence),
      presence: getPresence(basicPresence),
    }
  } catch (e) {
    logError(e)
  }

  return { activity: undefined, presence: undefined }
}

async function queryInstalledGames(
  accountId: string,
  accessToken: string,
): Promise<PsnAccount.InstalledGamesSnapshot | undefined> {
  const params = new URLSearchParams([
    ["operationName", GET_USER_DEVICES_OP],
    ["variables", "{}"],
    [
      "extensions",
      JSON.stringify({
        persistedQuery: {
          version: 1,
          sha256Hash: GET_USER_DEVICES_HASH,
        },
      }),
    ],
  ])

  try {
    const response = await fetch(`${GRAPHQL_URL}?${params.toString()}`, {
      method: "GET",
      headers: {
        Authorization: "Bearer " + accessToken,
        Accept: "application/json",
        "Content-Type": "application/json",
        "apollographql-client-name": APOLLO_CLIENT_NAME,
        "apollographql-client-version": APOLLO_CLIENT_VERSION,
      },
      signal: AbortSignal.timeout(GRAPHQL_REQUEST_TIMEOUT_MS),
    })

    if (response.status >= 400 && response.status < 600) {
      debug(
        `Unable to retrieve PSN installed games. API response: "${response.status}:${response.statusText}"`,
      )
      return undefined
    }

    const body = (await response.json()) as GraphQLGetUserDevicesResponse
    if (Array.isArray(body.errors) && body.errors.length > 0) {
      debug(
        `PSN getUserDevices GraphQL returned ${body.errors.length} error(s).`,
      )
      return undefined
    }

    const rawDevices = body.data?.deviceStorageDetailsRetrieve
    if (!Array.isArray(rawDevices)) {
      debug("PSN getUserDevices response missing deviceStorageDetailsRetrieve.")
      return undefined
    }

    const consoles: PsnAccount.InstalledConsoleGames[] = []
    for (const item of rawDevices as GraphQLDeviceStorageRaw[]) {
      if (!item || typeof item !== "object") {
        continue
      }
      const duid = typeof item.duid === "string" ? item.duid : ""
      const platform =
        typeof item.devicePlatform === "string" ? item.devicePlatform : ""
      if (
        !duid ||
        duid === PS4_PLACEHOLDER_DUID ||
        platform !== "PS5" ||
        !item.deviceStorageDetails ||
        typeof item.deviceStorageDetails !== "object"
      ) {
        continue
      }

      const rawGames = Array.isArray(item.deviceStorageDetails.installedGames)
        ? (item.deviceStorageDetails
            .installedGames as GraphQLInstalledGameRaw[])
        : []

      const installedGames: PsnAccount.InstalledGame[] = []
      for (const raw of rawGames) {
        if (!raw || typeof raw !== "object") {
          continue
        }
        const titleId =
          typeof raw.titleId === "string" ? raw.titleId.trim() : ""
        if (!titleId) {
          continue
        }
        const name =
          typeof raw.name === "string" && raw.name.trim().length > 0
            ? raw.name.trim()
            : titleId
        const platforms = Array.isArray(raw.targetPlatforms)
          ? raw.targetPlatforms.filter(
              (p): p is string => typeof p === "string" && p.length > 0,
            )
          : []
        const rawBytes = raw.installationSize?.bytes
        const sizeBytes =
          typeof rawBytes === "number" && Number.isInteger(rawBytes)
            ? rawBytes
            : null
        const rawUrl = raw.media?.url
        const imageUrl =
          typeof rawUrl === "string" && rawUrl.trim().length > 0
            ? rawUrl.trim()
            : null

        installedGames.push({
          titleId,
          name,
          platforms,
          sizeBytes,
          imageUrl,
        })
      }

      const deviceName =
        typeof item.deviceName === "string" && item.deviceName.trim().length > 0
          ? item.deviceName.trim()
          : platform

      consoles.push({
        deviceName,
        devicePlatform: platform,
        installedGames,
      })
    }

    return {
      observedAt: new Date().toISOString(),
      accountId,
      consoles,
    }
  } catch (e) {
    logError(e)
    return undefined
  }
}

function getActivity(
  basicPresence: BasicPresenceResponse["basicPresence"],
): PsnAccount.AccountActivity | undefined {
  if (basicPresence?.gameTitleInfoList?.length > 0) {
    const [activeTitle] = basicPresence.gameTitleInfoList

    return {
      titleId: activeTitle.npTitleId,
      titleImage: activeTitle.npTitleIconUrl ?? activeTitle.conceptIconUrl,
      titleName: activeTitle.titleName,
      platform: activeTitle.format?.toUpperCase() as NormalizedDeviceType,
      launchPlatform:
        activeTitle.launchPlatform?.toUpperCase() as NormalizedDeviceType,
    }
  }

  return undefined
}

function getPresence(
  basicPresence: BasicPresenceResponse["basicPresence"],
): PsnAccount.AccountPresence | undefined {
  if (basicPresence === undefined || basicPresence === null) {
    return undefined
  }

  const onlineStatus =
    basicPresence.primaryPlatformInfo?.onlineStatus ??
    basicPresence.onlineStatus

  // without an explicit status we cannot tell offline from "not supplied"
  if (onlineStatus !== "online" && onlineStatus !== "offline") {
    return undefined
  }

  const lastOnlineDate =
    basicPresence.primaryPlatformInfo?.lastOnlineDate ??
    basicPresence.lastOnlineDate
  const platform =
    basicPresence.primaryPlatformInfo?.platform ?? basicPresence.platform

  return {
    online: onlineStatus === "online",
    lastOnline:
      typeof lastOnlineDate === "string" &&
      !Number.isNaN(Date.parse(lastOnlineDate))
        ? lastOnlineDate
        : null,
    platform:
      typeof platform === "string" && platform.length > 0
        ? platform.toUpperCase()
        : null,
    polledAt: Date.now(),
  }
}

async function getRefreshedAccountAuthInfo({
  authInfo,
  npsso,
}: PsnAccount): Promise<PsnAccountAuthenticationInfo> {
  if (Date.now() < authInfo.accessTokenExpiration) {
    return authInfo
  }

  if (Date.now() < authInfo.refreshTokenExpiration) {
    const authResponse = await psnApi.exchangeRefreshTokenForAuthTokens(
      authInfo.refreshToken,
    )
    return convertAuthResponseToAuthInfo(authResponse)
  }

  const accessCode = await psnApi.exchangeNpssoForCode(npsso)
  const authResponse = await psnApi.exchangeCodeForAccessToken(accessCode)
  return convertAuthResponseToAuthInfo(authResponse)
}

function convertAuthResponseToAuthInfo(
  authResponse: psnApi.AuthTokensResponse,
): PsnAccountAuthenticationInfo {
  return {
    accessToken: authResponse.accessToken,
    refreshToken: authResponse.refreshToken,
    accessTokenExpiration: getExpirationDateValue(authResponse.expiresIn),
    refreshTokenExpiration: getExpirationDateValue(
      authResponse.refreshTokenExpiresIn,
    ),
  }
}

function getExpirationDateValue(expirationOffset: number): number {
  const now = new Date()
  now.setSeconds(now.getSeconds() + expirationOffset)
  return now.valueOf()
}
