import type MQTT from "async-mqtt"
import createDebugger from "debug"
import { call, delay, getContext, select } from "redux-saga/effects"

import { PsnAccount } from "../../psn-account"
import { MQTT_CLIENT } from "../../services"
import { createErrorLogger } from "../../util/error-logger"
import { HaMqtt } from "../../util/ha-mqtt"
import { getAccounts } from "../selectors"
import type { Account } from "../types"

const debug = createDebugger("@ha:ps5:installed-games")
const logError = createErrorLogger()

export const INSTALLED_GAMES_POLL_INTERVAL_MS = 6 * 60 * 60 * 1000

type Publish = (
  topic: string,
  message: string | Buffer,
  opts: MQTT.IClientPublishOptions,
) => Promise<MQTT.IPublishPacket>

export interface PublishedInstalledGame {
  title_id: string
  name: string
  platforms: string[]
  size_bytes: number | null
  image_url: string | null
  console_name: string
}

export function buildInstalledGamesPayload(
  account: Pick<Account, "accountId" | "accountName">,
  snapshot: PsnAccount.InstalledGamesSnapshot,
) {
  const seen = new Map<string, PublishedInstalledGame>()
  for (const consoleItem of snapshot.consoles) {
    for (const game of consoleItem.installedGames) {
      if (!seen.has(game.titleId)) {
        seen.set(game.titleId, {
          title_id: game.titleId,
          name: game.name,
          platforms: game.platforms,
          size_bytes: game.sizeBytes,
          image_url: game.imageUrl,
          console_name: consoleItem.deviceName,
        })
      }
    }
  }

  return {
    observed_at: snapshot.observedAt,
    account_id: account.accountId,
    account_name: account.accountName,
    consoles: snapshot.consoles.map((c) => ({
      device_name: c.deviceName,
      device_platform: c.devicePlatform,
      installed_count: c.installedGames.length,
    })),
    games: Array.from(seen.values()),
  }
}

export function* checkPsnInstalledGames() {
  try {
    const mqtt: MQTT.AsyncClient = yield getContext(MQTT_CLIENT)
    const accounts: Account[] = yield select(getAccounts)
    const publish = mqtt.publish.bind(mqtt)

    for (const account of accounts) {
      try {
        const snapshot: PsnAccount.InstalledGamesSnapshot | undefined =
          yield call<typeof PsnAccount.fetchInstalledGames>(
            PsnAccount.fetchInstalledGames,
            account,
          )

        if (!snapshot || snapshot.consoles.length === 0) {
          continue
        }

        const payload = buildInstalledGamesPayload(account, snapshot)
        debug(
          `Publishing ${payload.games.length} installed PS5 game(s) for account '${account.accountName}'.`,
        )

        yield call<Publish>(
          publish,
          HaMqtt.getAccountInstalledGamesTopic(account.accountId),
          JSON.stringify(payload),
          { qos: 1, retain: true },
        )
      } catch (e) {
        logError(e)
      }
    }
  } catch (e) {
    logError(e)
  }
}

function* pollPsnInstalledGames() {
  while (true) {
    yield call(checkPsnInstalledGames)
    yield delay(INSTALLED_GAMES_POLL_INTERVAL_MS)
  }
}

export { pollPsnInstalledGames }
