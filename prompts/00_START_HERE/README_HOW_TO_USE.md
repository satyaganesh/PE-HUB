# How to Use This 45-Day Development Package

## 1. Open repository in Cursor
Open the project folder in Cursor. Ensure Node.js, Docker, and Git are installed.

## 2. Provide the master brief
Paste MASTER_PRODUCT_AND_ENGINEERING_BRIEF.md into Cursor context first.

## 3. Execute one daily prompt at a time
Open a daily prompt file (e.g. DAY_01_REPOSITORY_FOUNDATION.md), copy its entire content, paste into Cursor Agent. Run only that day.

## 4. Review Cursor's plan
Cursor must inspect repo, propose plan, implement only scoped work. Review before accepting.

## 5. Review code changes
Inspect git diff. Ensure no unrelated changes or secrets.

## 6. Run tests
Run the test commands Cursor reports. Verify pass.

## 7. Git checkpoints
Create a commit per day after verification (manual). Suggested message provided in report.

## 8. Verify acceptance criteria
Check each day's acceptance criteria.

## 9. Proceed to next day
Only after current day complete and prerequisites satisfied. Never skip days.

## Notes
- Do not run multiple days in one session.
- Keep local Docker services running.
- Never commit secrets.
