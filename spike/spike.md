# Spike: the nine Google facts

The plan for the Gmail and Calendar sources rests on nine facts about Google services. This note gives one answer for each.

**Route.** Route B. The test Google Cloud project and the project of the OAuth client both have billing off, so no live Google call was made. Each answer below comes from Google's documentation (quoted, with its address) or from the Pub/Sub emulator. Every answer is marked **to confirm in the shadow run**.

**Date.** 2026-12-22.

## Answers

| # | Fact | Answer | Source |
|---|---|---|---|
| 1 | A Gmail page token (the stored `historyId`) still works after a restart | **Yes**, within its life. The cursor lives on Google's side; a restart only has to read it back from storage. It lives "typically ... at least a week, but in some rare circumstances ... only a few hours". A cursor that is too old gives HTTP 404, and the client must sync again from the start (the Gmail source already does this: `packages/gmail/README.md`). | [users.history.list](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.history/list): "you can store the returned `historyId` for a future request." "Supplying an invalid or out of date `startHistoryId` typically returns an `HTTP 404` error code." |
| 2 | A second Gmail watch on the same user, with another topic, replaces the first | **Not stated** in the documentation. The method says only "Set up or update a push notification watch on the given user mailbox", which points to one watch per user and project, updated in place. The topic must be in the project that makes the watch call. | [users.watch](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users/watch): "the "my-project-identifier" portion must exactly match your Google developer project id (the one executing this watch request)." |
| 3 | Two push subscriptions on one topic both receive the message | **Yes.** Each subscription gets its own copy. The emulator confirms it: one publish reached two pull and two push subscriptions on one topic (fixtures `pubsub-pull-reader-a.json`, `pubsub-pull-reader-b.json`, `pubsub-push-delivery-a.json`, `pubsub-push-delivery-b.json`, all with `messageId` 1). | [Pub/Sub basics](https://docs.cloud.google.com/pubsub/docs/pubsub-basics): "Each subscription receives a copy of A and B messages from the topic." |
| 4 | The HTTPS requirement for Pub/Sub push | **Production: public HTTPS** with a certificate signed by a certificate authority. **Emulator: plain http** is accepted (fixture `pubsub-subscription-create-push-http.json` keeps the `http://` scheme of the endpoint it accepted). So a local test can use the emulator, and the shadow run needs the public HTTPS route. | [Create push subscription](https://docs.cloud.google.com/pubsub/docs/create-push-subscription): "A publicly accessible HTTPS address." "The server for the push endpoint must have a valid SSL certificate signed by a certificate authority." [Emulator](https://docs.cloud.google.com/pubsub/docs/emulator): "you can use unencrypted push endpoints (that is, `http`)" |
| 5 | What billing and API enablement topic creation needs | **The Pub/Sub API must be enabled** on the project, and Gmail needs publish rights on the topic. **Billing: not stated** in the pages read; with billing off on both projects, this is the first thing the shadow run checks. | [Pub/Sub basics](https://docs.cloud.google.com/pubsub/docs/pubsub-basics): "Enable the Pub/Sub API." [Gmail push guide](https://developers.google.com/workspace/gmail/api/guides/push): "grant `publish` privileges to `gmail-api-push@system.gserviceaccount.com`." |
| 6 | A Desktop OAuth client can omit the secret when it uses PKCE | **Yes** by the documentation: `client_secret` is marked optional in the token exchange, and Desktop apps are public clients that must use PKCE. The sign-in code already sends the secret only when one is set (`src/auth/index.mjs`). | [OAuth for native apps](https://developers.google.com/identity/protocols/oauth2/native-app): "`client_secret` Optional". "Desktop apps are public clients and cannot keep secrets confidential. Always use PKCE". |
| 7 | `calendar.readonly` is a sensitive scope | **Not stated** in the Calendar scope table read. For comparison, `gmail.readonly` is listed under restricted scopes. The class shows on the consent screen settings of the project; the shadow run reads it there. | [Gmail scopes](https://developers.google.com/workspace/gmail/api/auth/scopes): `gmail.readonly` under "Restricted scopes". |
| 8 | `events.get` returns a deleted event | **Yes**, with `status: "cancelled"`, not 404 or 410, for as long as Google keeps it; cancelled events "will eventually disappear". | [Events resource](https://developers.google.com/workspace/calendar/api/v3/reference/events): "The event is cancelled (deleted). ... The get method always returns them." |
| 9 | The production OAuth client can be reused for the test project | **Not across projects.** APIs are called against the project that owns the OAuth client, and a Gmail watch topic must be in that same project (fact 2). Reuse means the test runs in the client's project, with the API enabled there; a separate test project needs its own client. | [OAuth for native apps](https://developers.google.com/identity/protocols/oauth2/native-app): "use the credentials to access APIs that you have enabled for that project." |

All nine: **to confirm in the shadow run.** Facts 2, 5 (billing) and 7 have no documented answer, so the shadow run settles them first.

## Fixtures

`test/fixtures/google/` holds the Pub/Sub emulator replies of one run: topic create, pull and push subscription create, one publish, a pull on two subscriptions and a push to two subscriptions. The published body is a Gmail push body in its documented shape, with a made-up address. There are no Gmail or Calendar replies: on route B nothing called them.

**Redaction command**, run on each reply before it is saved:

```sh
node scripts/redact.mjs <reply.json> test/fixtures/google/<name>.json
```

It replaces credential keys and handles (tokens, codes, secrets, page and sync tokens, ack ids, etags) with `<redacted:token>`, text a person writes (snippets, subjects, summaries, header values, Pub/Sub data that is not JSON) with `<redacted:text>`, every email address with `<redacted:email>`, and push and web addresses with `<redacted:url>` (the scheme stays). Pub/Sub data that decodes to JSON is redacted inside and encoded again.

`test/spike-fixtures.test.mjs` scans every fixture, with its Pub/Sub data decoded, for token shapes and addresses, and fails when a second redaction would change a fixture. A token planted in `pubsub-publish.json` made it fail with `pubsub-publish.json matches /ya29\.[\w.-]+/g`; the plant was then removed.

## Runtime hosts

No new runtime host. The emulator runs on the local machine. Topic and subscription creation (Pub/Sub) is a setup step the user runs with `gcloud` or the console, not a call the sources make. The hosts the sources call are already in `packages/gmail/src/constants.mjs` and `packages/gcal/src/constants.mjs`. The plan named `src/constants.mjs`; that file is gone, as the host lists now live in each adapter package.
