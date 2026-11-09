# Channel administration

Distributed gateways seed their configured rooms into a replicated JetStream KV bucket. The admin API accepts a separate bearer secret when `CHANNEL_ADMIN_TOKEN` is set. Admin settings are shared by all gateways and workers in the namespace. A normal chat JWT grants access only to the channel IDs in its claims.

| Method and path | Result |
| --- | --- |
| `GET /api/channels` | List active policies and their revisions |
| `POST /api/channels` | Create a room, returning its policy and revision |
| `PUT /api/channels/:id` | Replace a room’s mutable policy using `If-Match` |
| `DELETE /api/channels/:id` | Retire a room using `If-Match` |

Create a room and capture its quoted revision from the `ETag` header.

```sh
curl -i -X POST http://127.0.0.1:8088/api/channels \
  -H "Authorization: Bearer $CHANNEL_ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"id":"release-party","name":"Release Party","rateLimit":{"rate":4,"burst":8},"moderation":{"action":"block","phrases":["fake giveaway"]}}'
```

Send that quoted revision in `If-Match` when updating or deleting the room. A stale revision returns HTTP 409 and a missing revision returns HTTP 428. Read the latest policy before retrying. Room IDs are immutable, and a retired ID remains reserved so an unrelated new room cannot expose the old room’s retained messages.

Room-specific rate limits are enforced independently on each gateway. Room-specific phrase rules are compiled when the configuration changes and applied by the processing worker. Enabling or changing a policy takes effect as gateways and workers receive the catalog update. The cluster view reports active viewer counts from the gateways and accepted and blocked totals from a durable outcome observer.

The totals observer counts retained decisions when first started and follows subsequent outcomes. It stores the latest counted sequence with each channel’s totals, so a redelivered outcome cannot increment a counter twice. Records that already expired from the outcomes stream before the observer could see them are outside the totals.
