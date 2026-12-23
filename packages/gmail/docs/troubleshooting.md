# Troubleshooting

## `create()` throws a `config` error

A required setting is empty: `account`, or `oauth.clientId` when no `client` is given, or the environment variable that holds the refresh token. Or only some of the push settings are given: `audience`, `serviceAccountEmail` and `verifier.verifyIdToken` go together. Or `acceptFilter` is not `strict` or `keep-everything`, or `maxMessagesPerRead` is not a whole number from 1 up. Fix the setting; the source refuses to start rather than accept unchecked pushes.

## unpoll stops with exit 4

Gmail refused the sign-in (401), or Google refused the refresh token. Sign in again and put the new refresh token in the environment.

## Every push is refused

`verify` answers with a kind and a reason:

| Kind | Meaning | Fix |
|---|---|---|
| `missing` | No `Authorization: Bearer` header. | Set the push authentication service account on the subscription. |
| `invalid` | The token failed: wrong audience, a different service account email, or an unverified email. | Match `audience` and `serviceAccountEmail` to the subscription. |
| `unavailable` | The verifier could not reach Google's keys (network error). | Retry; the sender should retry too. |

## Mail arrives but no messages are delivered

- The default filter is `strict`: a message is delivered only if the receiving server reported `dmarc=pass` with a matching `header.from` domain. Set `acceptFilter` to `keep-everything` to see them; the DMARC result is then in `data.dmarc`, and `data.dmarcPass` says whether it passed with an aligned domain.
- The DMARC check trusts only an `Authentication-Results` header whose server id equals `trustedServerId` (default `mx.google.com`). If your messages carry another id, set `trustedServerId`.
- Only messages added to the INBOX are read. Mail filed straight to another label is skipped.

## A large backlog arrives over several polls

One read fetches at most `maxMessagesPerRead` messages, so it ends inside unpoll's time limit. The next read goes on from where it stopped. If reads still run out of time, lower `maxMessagesPerRead`.

## The cursor was too old (404)

Gmail no longer knows the saved cursor. The source then runs `backfill` if you gave one, and starts again at the mailbox's current history id. If the backfill or the profile call fails, the read fails and the cursor stays as it was; the next poll tries again. Without a `backfill`, mail that arrived during the gap is not delivered, and the source logs one `warn` entry, "mail was skipped", with `fromHistoryId`, `toHistoryId` and `at`, through the `log` function you gave.

## The watch lapses

A watch lasts about 7 days and is renewed when less than 4 days remain. If nothing calls `renewWatch`, pushes stop after the expiry, and mail still arrives on the poll interval. Call `renewWatch` on a timer. Pass `{ force: true }` to renew now.

## Registering the watch fails

Check that Gmail's publisher account holds the publisher role on the topic (setup step 2) and that `topicName` is the full `projects/.../topics/...` name.
