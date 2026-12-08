# shield (FriendShield)

Request filtering. Source: `packages/shield/src`.

## Rules

A rule is JSON and is compiled once into a matcher function (`compileRule`, `compileRules`).

```json
{
  "id": "login-throttle",
  "action": "throttle",
  "when": { "methods": ["POST"], "pathRegex": "^/login" },
  "throttle": { "limit": 5, "windowMs": 60000 }
}
```

| Condition | Matches when |
| --- | --- |
| `methods` | the method is in the list (case insensitive) |
| `pathRegex` | the regular expression matches the path without query |
| `contentTypes` | the media type of `content-type`, without parameters, is in the list |
| `headerPresent` | every listed header is present |
| `headerAbsent` | none of the listed headers is present |
| `bodySizeOver` | the declared body size is larger |
| `anomalyScoreAtLeast` | the FriendCheck score is at least the value |

All present conditions must hold; an empty `when` matches everything. Unknown fields, an invalid
regular expression, a missing `throttle` on a throttle rule or a duplicate id raise `RuleError`
with the path of the offending field.

| Action | Effect |
| --- | --- |
| `log` | the rule id is reported, evaluation continues |
| `allow` | the request is allowed, later rules and limits are skipped |
| `block` | `403` |
| `challenge` | `403` with a FriendCheck challenge, unless the client holds a valid pass |
| `throttle` | counted per client in a sliding window; over the limit → `429` |

## Decision order

`Shield.inspect` evaluates, in this order, and stops at the first decision:

1. ban list → block
2. anomaly score at or above the scorer threshold (70) → block, no challenge
3. rules, in order
4. zone rate limit → throttle
5. `underAttack` and no valid pass → challenge
6. allow

## Rate limits

- `SlidingWindowCounter`: current fixed window plus the previous one weighted by its remaining
  overlap. Two integers per key.
- `TokenBucket`: `capacity` tokens per key, refilled continuously at `refillPerSecond`.
- `RateLimiter` combines a per zone window, a per client window and a per client burst bucket:
  `{ perClient, perZone?, burst? }`.

`Retry-After` is derived from the window or the bucket that rejected the request.

## Ban list

`BanList` holds keys with a deadline. With `ban: { afterViolations, ttlMs }` a client that is
throttled `afterViolations` times within `ttlMs` is banned for `ttlMs` in that zone.

## Policy updates

`Shield.configure(zone, policy)` compiles first and installs only on success. Applying an identical
policy is a no-op, so counters survive configuration polls. `validateZonePolicy` compiles without
installing.

## Limits

Counters are per process. There is no managed rule set and no payload inspection: rules see the
method, path, headers, declared body size and score, not the body.
