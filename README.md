# Holiday Wordle on Render

A Holiday Wordle game where players enter their name and work email. Each email gets one
game, guesses are stored in Postgres, and there is a shared leaderboard, an organizer
results table, CSV export, and a solve celebration.

Note: emails are not verified. Someone could enter another email to play again.

## Environment variables

- WORDLE_ANSWER: The five-letter answer, for example CAROL.
- ADMIN_PASSWORD: Password for the organizer view. Keep it private.
- ALLOWED_EMAIL_DOMAINS: Comma-separated work email domains. Default: agilebits.com.
- PUZZLE_ID: Change this for a new puzzle, for example day-1.
- DATABASE_URL and SESSION_SECRET are created by render.yaml.
