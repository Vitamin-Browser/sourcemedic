# Keep Vitamin and SourceMedic in sync

[SourceMedic](https://github.com/Vitamin-Browser/sourcemedic) is the upstream
for shared runtime code. Vitamin owns model training and evaluation and pins
the upstream commit in [sourcemedic-runtime.json](../../config/sourcemedic-runtime.json).

Run this from the Vitamin checkout, using a local SourceMedic clone that has
the pinned commit:

```sh
python3 scripts/check_sourcemedic_drift.py --upstream /home/werg/sourcemedic
```

The check compares Vitamin's working files, including uncommitted changes,
with Git blobs at the pinned upstream commit. It also checks the runtime
dependency lock and Node engine range. The shared module list comes from the
runtime builder. Vitamin-specific release settings and training files stay
outside the comparison. CI fetches the exact commit and runs the same check.

When changing a shared file, review existing local changes on both sides
first. Keep local-only work in a commit, patch, or separate copy. Land the
shared change in SourceMedic, then update the corresponding Vitamin files
and the pin together. If Vitamin already has a fix, review it and bring it
upstream before updating the pin. The check reports differences and leaves
both trees untouched.

For a new checkpoint, record the tested Hub revision, SourceMedic runtime
commit and client version, prompt and manifest versions, and smoke-test
evidence in the [Athelas compatibility record](https://github.com/Vitamin-Browser/sourcemedic/blob/main/service/config/athelas-compatibility.json).
