---
name: rest-api-call
description: Call a REST API from a coding session — read the docs, keep the key in an env var, one safe request first, then errors, pagination and rate limits.
category: Coding
surface: coding
---
# Call a REST API from a coding session

Use this when the owner wants data from, or an action on, a web service's HTTP API, inside this session's workspace.

## Steps

1. **Read the API docs** for the endpoint: method, URL, auth scheme, required parameters, rate limits, pagination style. `web_pipe` or `scrape_as_markdown` on the official docs page; never guess an endpoint.
2. **Credentials stay out of code and chat.** The key must reach the shell as an environment variable (for example `$SERVICE_API_TOKEN`). If the owner pastes a key in the conversation, store it with `store_secret` so it becomes an env var for coding sessions, then refer to it only by name. Never print it, log it, commit it or write it to a file in the repository.
3. **Start with one safe, read-only request** using `run_command`, for example:

```
curl -sS -w '\nHTTP %{http_code}\n' -H "Authorization: Bearer $SERVICE_API_TOKEN" -H "Accept: application/json" "https://api.example.com/v1/items?limit=5"
```

   Check the status code and the shape of the JSON before writing any code around it.
4. **Write a small script** (in the repo's language) when you need more than a couple of calls: read the token from the environment, set a timeout, retry 429 / 5xx with backoff, honour `Retry-After`, follow the documented pagination until the end, and fail loudly on 4xx with the response body.
5. **Writes need care.** For POST / PUT / PATCH / DELETE on real data, show the owner exactly what will change and get a clear yes first; prefer the service's sandbox or test mode when it has one.
6. **Report**: what you called, the result (counts, a sample), and any errors with their status codes. Save larger results to a file in the workspace rather than pasting them.

## Rules

- Respect the service's terms and rate limits.
- Do not disable TLS verification to make an error go away; find the real cause.
