# Setting up Gmail push

The Gmail source needs one thing on the Google side: an OAuth grant with the `gmail.readonly` scope (step 4). With that alone, unpoll reads the mailbox on its poll interval. Pushes are optional and make delivery sooner; they need two more things: a Pub/Sub topic that Gmail publishes to, and a push subscription that calls your receiver (steps 1 to 3). Replace the example names below with your own.

## 1. Create the topic

```
gcloud pubsub topics create gmail-push
```

The full name, `projects/<your-project>/topics/gmail-push`, is the `topicName` you give to `create()`.

## 2. Let Gmail publish to the topic

Gmail publishes as a Google-managed service account. Grant it the publisher role on the topic:

```
PUSH_SA=gmail-api-push
gcloud pubsub topics add-iam-policy-binding gmail-push --member=serviceAccount:${PUSH_SA}@system.gserviceaccount.com --role=roles/pubsub.publisher
```

Without this grant, registering the watch fails.

## 3. Create the push subscription

Create a service account that Pub/Sub will sign its calls with, then the subscription:

```
PUSHER_SA=gmail-pusher
gcloud iam service-accounts create gmail-pusher
gcloud pubsub subscriptions create gmail-push-sub --topic=gmail-push --push-endpoint=https://your-host.example/push --push-auth-service-account=${PUSHER_SA}@your-project.iam.gserviceaccount.com --push-auth-token-audience=https://your-host.example/push
```

Map these to the settings of `create()`:

| Subscription setting | `create()` setting |
|---|---|
| Authentication service account | `serviceAccountEmail` |
| Token audience | `audience` |

The source rejects a push whose bearer token is missing, has the wrong audience, comes from another service account or has an unverified email.

## 4. Grant the OAuth scope

Create an OAuth client in the same project and authorize the mailbox with the scope:

```
https://www.googleapis.com/auth/gmail.readonly
```

That one scope covers listing history, reading message headers, reading the profile and registering the watch. The source asks for nothing else and never sends mail. Keep the refresh token of the grant in the environment of unpoll, as `GMAIL_REFRESH_TOKEN` (or the name you give in `oauth.refreshTokenEnv`), and the client secret, if your client has one, as `GMAIL_CLIENT_SECRET`. The source asks Google for a fresh access token when the last one is about to expire. A refused refresh token stops unpoll with exit 4: sign in again.

## 5. Point unpoll at it

Name this package as the `module` of a source entry in the settings file, with your `account` and `oauth.clientId` (the README shows the entry), and run `unpoll run`. No other code is needed.

## 6. Pushes (optional, when you embed unpoll)

Create the source with the push settings of step 3 and a verifier, pass `source.verify` as unpoll's `verify` option, and call `renewWatch()` on a timer (once an hour is plenty) so the watch is registered and renewed before it lapses. Each push then starts the next read at once.
