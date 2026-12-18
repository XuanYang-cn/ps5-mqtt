import { expectSaga } from "redux-saga-test-plan"
import * as matchers from "redux-saga-test-plan/matchers"
import { throwError } from "redux-saga-test-plan/providers"

import { PsnAccount } from "../../../psn-account"
import { MQTT_CLIENT } from "../../../services"
import { getAccounts } from "../../selectors"
import type { Account } from "../../types"
import { checkPsnInstalledGames } from "../poll-installed-games"

const makeAccount = (overrides: Partial<Account> = {}): Account => ({
  accountId: "111",
  accountName: "Neal",
  npsso: "x",
  authInfo: {
    accessToken: "tok",
    accessTokenExpiration: Date.now() + 60_000,
    refreshToken: "ref",
    refreshTokenExpiration: Date.now() + 3600_000,
  },
  preferredDevices: {},
  ...overrides,
})

describe("Poll PSN installed games saga", () => {
  test("publishes retained installed games snapshot for accounts with PS5 consoles", async () => {
    const publish = jest.fn().mockResolvedValue({})
    const account = makeAccount()

    await expectSaga(checkPsnInstalledGames)
      .provide([
        [matchers.getContext(MQTT_CLIENT), { publish }],
        [matchers.select(getAccounts), [account]],
        [
          matchers.call(PsnAccount.fetchInstalledGames, account),
          {
            observedAt: "2026-12-18T06:30:00.000Z",
            accountId: "111",
            consoles: [
              {
                deviceName: "PS5-127",
                devicePlatform: "PS5",
                installedGames: [
                  {
                    titleId: "PPSA00001_00",
                    name: "Phantom Blade Zero",
                    platforms: ["PS5"],
                    sizeBytes: 50_000_000_000,
                    imageUrl: "https://example.test/pbz.jpg",
                  },
                ],
              },
            ],
          },
        ],
      ])
      .run()

    expect(publish).toHaveBeenCalledTimes(1)
    const [topic, rawMsg, opts] = publish.mock.calls[0]
    expect(topic).toBe("ps5-mqtt/account/111/installed_games")
    expect(opts).toEqual({ qos: 1, retain: true })
    expect(JSON.parse(rawMsg)).toEqual({
      observed_at: "2026-12-18T06:30:00.000Z",
      account_id: "111",
      account_name: "Neal",
      consoles: [
        {
          device_name: "PS5-127",
          device_platform: "PS5",
          installed_count: 1,
        },
      ],
      games: [
        {
          title_id: "PPSA00001_00",
          name: "Phantom Blade Zero",
          platforms: ["PS5"],
          size_bytes: 50_000_000_000,
          image_url: "https://example.test/pbz.jpg",
          console_name: "PS5-127",
        },
      ],
    })
  })

  test("does not overwrite retained topic when fetch fails or returns no PS5 consoles", async () => {
    const publish = jest.fn().mockResolvedValue({})
    const a1 = makeAccount({ accountId: "111" })
    const a2 = makeAccount({ accountId: "222" })

    await expectSaga(checkPsnInstalledGames)
      .provide([
        [matchers.getContext(MQTT_CLIENT), { publish }],
        [matchers.select(getAccounts), [a1, a2]],
        [
          matchers.call(PsnAccount.fetchInstalledGames, a1),
          throwError(new Error("boom")),
        ],
        [matchers.call(PsnAccount.fetchInstalledGames, a2), undefined],
      ])
      .run()

    expect(publish).not.toHaveBeenCalled()
  })
})
