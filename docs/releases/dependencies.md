# Dependency refresh

- Update the lockfile within the existing dependency ranges, including Next.js 16.5.1, Prisma 7.10.1 and cross-spawn 7.1.2.
- Use Effect 3.22.6 only for @prisma/config (GHSA-7589-6fvf-x4pw). Remove the scoped override once Prisma itself pins a patched version.
- No environment, database or API changes. The CI audit gate remains enabled.
