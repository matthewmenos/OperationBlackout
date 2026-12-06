# Operation Blackout

A browser-based tactical FPS built with a React/TypeScript interface and a
Three.js gameplay engine. A Node.js/Express API and PostgreSQL store operator
accounts, saved solo runs, and the community leaderboard.

## Local development

Requirements: Node.js 20+ and Docker Compose.

1. Copy `.env.example` to `.env`. The sample database URL targets the local
   PostgreSQL service; replace `SESSION_SECRET` with a random value of at least
   32 characters.
2. Start the database and install dependencies:

   ```sh
   docker compose up -d postgres
   npm install
   ```

3. Start the React client and API:

   ```sh
   npm run dev
   ```

Open the Vite URL shown in the terminal. The API applies the database migration
on startup. Google sign-in is optional; configure `GOOGLE_CLIENT_ID` and
`GOOGLE_CLIENT_SECRET` in `.env`, and register
`http://localhost:5173/api/auth/google/callback` as an authorized Google OAuth
redirect URI. Guest play does not require an account.

## iOS and Android app

The native Expo app lives in `mobile/`. It has a standalone 3D solo campaign,
touch controls, email/password and Google accounts, operator stats, leaderboard
access, and saving authenticated game results. Mobile passwords follow the
existing 12-character minimum. Guest play remains available and guest results
are not submitted.

1. Copy `mobile/.env.example` to `mobile/.env`. Set `EXPO_PUBLIC_API_URL` to the
   deployed API origin. For a physical device on a local network, use the
   development machine's LAN address rather than `localhost`.
2. To enable native Google sign-in, configure iOS and Android OAuth client IDs
   in `mobile/.env` and set the matching `GOOGLE_IOS_CLIENT_ID` and
   `GOOGLE_ANDROID_CLIENT_ID` API environment variables. The OAuth clients must
   use the app's bundle/package ID (`com.operationblackout.mobile`); Android
   also requires the signing certificate's SHA fingerprint. The Expo web
   client ID, if used, must match `GOOGLE_CLIENT_ID` on the API. Google
   sign-in is hidden when no matching provider is configured.
3. Install and start Expo:

   ```sh
   cd mobile
   npm install
   npx expo start
   ```

4. Open Expo Go on iOS/Android and scan the development QR code, or run
   `npm run android` with an Android emulator installed. The iOS simulator and
   local iOS builds require macOS; on Windows, use Expo Go or EAS Build for iOS.
   Native Google OAuth requires an app build whose bundle/package identifiers
   match the configured Google OAuth clients; use an EAS development build
   rather than Expo Go for testing that sign-in flow.

In a mission, use the left stick to move (push it fully to sprint), drag the
right side to aim, and use the fire, aim, jump, reload, and weapon buttons.
Mobile multiplayer is not implemented yet.

## Vercel deployment

Connect the repository to Vercel; `vercel.json` configures the Vite build and
Node.js API functions for both top-level and nested `/api` routes. They share
the Express API handler. Add these environment variables to the Vercel project:

- `DATABASE_URL`: a PostgreSQL connection string. A pooled Neon connection
  string is recommended for serverless functions.
- `SESSION_SECRET`: a unique random value of at least 32 characters.
- `APP_ORIGIN`: the deployed site origin, such as `https://your-game.vercel.app`.
- `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` (optional): enable Google sign-in.
- `GOOGLE_IOS_CLIENT_ID` and `GOOGLE_ANDROID_CLIENT_ID` (optional): allow the
  mobile API to validate Google ID tokens from the native iOS/Android clients.

For Google sign-in, register
`https://your-game.vercel.app/api/auth/google/callback` as an authorized
redirect URI. The API applies the initial SQL migration on cold start.

## Notes

- Project-owned code is released under the MIT License in `LICENSE`.
  `mobile/LICENSE` retains the Expo template attribution; third-party
  dependencies retain their respective licenses.
- The React/TypeScript app owns all menus, profile, in-game HUD, results, and
  mobile controls. The gameplay engine keeps stable DOM IDs for its existing
  imperative UI updates; `index.html` is only the app mount point and document
  shell, with application styles loaded from `src/styles.css`.
- Solo missions now continue from clearing each district into recovering a
  field-intel cache, with a HUD waypoint, score bonus, and connected city
  streets on mobile.
- The browser game is transitioning from first-person wave survival to a
  third-person city-action experience with a player avatar, follow camera,
  enterable drivable cars, walking city residents, and district objectives.
- Rendering quality, particle effects, and rain/snow simulation are separated
  into `src/game/` modules. The renderer adjusts pixel ratio when sustained frame
  times are high, and skips scene rendering while the game is idle.
- Passwords use salted scrypt hashes. Session tokens are HTTP-only,
  SameSite cookies; only keyed hashes are stored in PostgreSQL.
- Email/password accounts do not yet include email verification or password
  recovery.
- Leaderboard results are client-submitted and not independently verified.
  Multiplayer scores are not submitted; authoritative multiplayer and
  anti-cheat validation are outside this version's scope.
