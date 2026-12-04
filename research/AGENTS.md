# Dataset provenance

Vitamin-generated tasks must use fresh OSS projects. Before assigning a project
to a simulated tester, check its canonical upstream and repository lineage against
the complete project history sources documented in the Vitamin collection's
`data_smeagol_upstream_apps/DIVERSITY.md`, section "Project selection for new waves".
Point `VITAMIN_HISTORY_ROOT` at those records when running the history auditors.
Prior training, validation and held-out use all count. Routes, versions,
deployments, renames, mirrors and forks share one application identity. Keep a
generated project's pages in one split, including when moving generated examples
between waves. If history cannot be established, do not claim freshness.

High-quality externally authored collection items may overlap at project level.
They retain external provenance when converted to a native harness or replayed.
A newly authored task on the same application counts as Vitamin-generated.

Record item origin in each wave's manifest. For generated tasks retain upstream,
pinned revision, split and wave. For imports retain collection, item ID and
original split. Apply freshness according to item origin at assembly, including
rehearsal rows. Preserve held-out boundaries and deduplicate examples. Shared
libraries and harness tools may recur across unrelated applications.

Keep private benchmark originals, maps, grading observations and generated model
responses outside public package artifacts. Do not treat the synthetic v0 corpus
as unseen data without a contender-specific exposure audit.
