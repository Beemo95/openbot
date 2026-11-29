## Shared agent links

Self-hosted hosts can install public shared-agent links from OpenBot. Template and skill reads use the fixed `openbot.run` origin without account credentials. The host validates the returned template, limits downloaded assets, and keeps the install behind the existing admin-only Team API route.

The mobile app also loads shared-template previews and avatars from the public origin when the user is signed in to a self-hosted account service.
