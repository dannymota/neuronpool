Each pool on the hosted service has a daily limit. It applies only to requests your pool answers.

## The Limits

| | Each pool |
| --- | --- |
| Tokens a day | 1 million |
| Tokens a day for one member | No limit of its own, or what the owner sets in Pool Settings |
| Concurrent requests | 4, or as many as its computers can answer at once if that is more |

A token is about three quarters of a word, so 1 million tokens is about 750,000 words of input and output.

The count resets at midnight UTC, which is 7 PM in New York in winter.

## When You Get Close

At 80 percent, the pool's page shows a message and replies carry the header `X-NeuronPool-Quota-Warning: 80`.

## When You Reach It

Requests stop until the count resets. Apps get the code 429, with one of these messages:

| Message | What it means |
| --- | --- |
| `pool_quota_exceeded` | The pool used its tokens for the day |
| `pool_member_quota` | You used your daily limit in this pool |
| `pool_busy` | Too many concurrent requests. Try again in a few seconds |

The reply says when to try again in `Retry-After`.

## No Limits

[Run your own server](/docs/self-hosting) and pools have no limits, except one a pool's owner sets for its members.
