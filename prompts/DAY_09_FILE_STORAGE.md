# DAY 09 — Private File Storage and Secure Upload Foundation

## A. Day and Phase
Day 09 | Phase 1 | Private file storage and secure upload foundation.

## B. Context
Abstract storage (local FS/S3) with signed URLs. Secure uploads.

## C. Prerequisites
Day 04.

## D. Scope
- Storage interface + local implementation (+ S3 stub).
- Upload endpoint with validation (type, size).
- File metadata entity.
- Virus scan placeholder hook.
- Access control checks.

## E. Functional Requirements
- POST upload (multipart), GET download (authorized).
- Max size config, allowed MIME types.
- Path traversal protection.

## F. Technical Implementation Guidance
- storage module, file entity, upload controller with multer.

## G. UI/UX Requirements
- Upload component with progress, errors.

## H. Security Requirements
- Validate MIME and magic bytes; sanitize filenames; store outside web root; signed URLs; no direct path exposure.

## I. Testing Requirements
- Upload validation tests, traversal tests.

## J. Acceptance Criteria
- Secure upload/download works.

## K. Documentation
- docs/FILE_STORAGE.md.

## L. Git and Repository Discipline
Standard.

## M. Final Completion Report
Standard. STOP.
