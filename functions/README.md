# Corps IA Firebase Functions

The browser sends authenticated requests to `aiGateway`; only this function uses the OpenRouter API key. The key must be stored in Firebase Secret Manager and must never be added to `index.html` or a client-side configuration file.

## Configure and deploy

1. Install the Firebase CLI and authenticate with the Firebase project owner account.
2. From the project root, run `firebase functions:secrets:set OPENROUTER_API_KEY --project corpsai`.
3. If the site uses a custom domain, create `functions/.env.corpsai` with `CORPSAI_ALLOWED_ORIGINS=https://your-domain.example`. Do not commit project-specific environment files.
4. Deploy the gateway and restrictive Firestore rules: `firebase deploy --project corpsai --only functions:aiGateway,firestore:rules`.
5. Enable the Firebase Authentication providers and authorize the site origin in Firebase Authentication.

The default allowed origins are `corpsai.web.app`, `corpsai.firebaseapp.com`, and localhost on any port. A custom origin must be explicitly configured before the browser can call the function.

Enable Firestore TTL on the `deleteAt` field for the `usageLogs` and `usageWindows` collection groups. Request logs are retained for 90 days; usage windows are retained for 90 days, or 400 days for monthly buckets.

## Plans and recharges

There is no payment provider or purchase webhook configured. Consequently, the pricing buttons do not charge or activate a plan. An administrator can set an account plan with `npm run set-plan -- <firebase-uid> <free|standard|pro|ultra> [YYYY-MM-DD]`; paid plans require an expiry date. A recharge grant is 1 000 FCFA in product value with a 300 FCFA API budget: `eco` grants 500 000 weighted tokens and `mixed` grants 250 000. Grant it with `npm run grant-pack -- <firebase-uid> <unique-grant-id> <eco|mixed>`. Run these commands from `functions` using credentials authorized for the Firebase project. Grant IDs are idempotent.

## Validation

Run `npm test` from `functions` to exercise the model allowlist, plan gates, UTC quota windows, spend cap, context compaction, and weighted-token calculations.
