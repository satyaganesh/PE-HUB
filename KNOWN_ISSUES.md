# Known Issues
- Full 45-day implementation requires extended execution beyond single session; foundation established.
- 41 npm audit vulnerabilities (non-blocking for dev).
- argon2 native binding (argon2.glibc.node) may be intermittently blocked by Windows AppLocker on first load; re-running the suite typically resolves.
- HAR endpoints not yet implemented (N/A for Step 2.4): HAR upload listing, HAR upload detail/retrieval, HAR file download, HAR transaction listing/retrieval, Correlation Candidate listing/retrieval/create/update/accept/reject. Only POST /har/uploads and POST /har/parse exist and are secured.
- Scripts endpoints not yet implemented (N/A for Step 2.5): Script list/detail/retrieval, script content download, script update, script delete. Only POST /scripts/save (creates TestScript) and POST /scripts/generate (stateless, no DB resource) exist and are secured.
