# Release SourceMedic

The public npm package is `@vitamin-browser/sourcemedic`. The publishing workflow
uses npm Trusted Publishing with GitHub Actions. The [first automated release](https://github.com/Vitamin-Browser/sourcemedic/actions/runs/47375429594)
published with signed provenance.

1. Update the changelog and `package.json` version on `main`.
2. Run `npm test` and `npm pack --dry-run` from the repository root.
3. Tag that commit with the matching `v<version>` and push the tag. The workflow
   verifies the checks and validates the tag before publishing.
4. Confirm the new version is visible on the public registry and install that
   version in a fresh consumer directory. Check the client export and CLI.

The workflow publishes prereleases to `next` and stable versions to `latest`.
Use `@next` in prerelease install instructions. Check actual dist-tags with
`npm view @vitamin-browser/sourcemedic dist-tags`.

If the npm trust association needs re-creating, configure the GitHub organization
`Vitamin-Browser`, repository `sourcemedic`, and workflow `npm-publish.yml` in
the npm package's Trusted Publishing settings. Leave the environment blank and
enable direct publish. Complete a successful publish within two days of
registering a new association. [npm Trusted Publishing documentation](https://docs.npmjs.com/trusted-publishers/)

Before a stable service release, verify a clean service install, a complete
transformation with a local inference fixture and a live transformation with
the pinned Athelas artifact. Record the runtime version, checkpoint revision and
verification result.

See the [Athelas handoff](athelas-handoff.md) for runtime ownership, checkpoint
compatibility metadata, and the model release evidence.
