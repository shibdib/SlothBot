# construction-direct checker (packed)

Extract into test/construction-direct/ and commit the tree on your PR branch:

```bash
mkdir -p test/construction-direct && base64 -d test/construction-direct-pkg.tgz.b64 | tar xz -C test/construction-direct && git rm -q test/construction-direct-pkg.tgz.b64 test/CONSTRUCTION-DIRECT-UNPACK.md
```

Then follow test/construction-direct/README.md (Required workflow for planner PRs).
