# Glossary

- **Syncing tab** (or **leader**): of the browser tabs sharing one local database, the one holding its Web Lock. It alone syncs with the server and writes to disk (D13).
- **Follower**: any other tab on that database. It reads the leader's changes over a BroadcastChannel and sends the leader its commands.
- **Takeover**: when the leader closes or dies, the browser frees the lock and a waiting follower becomes the leader, rereading disk first.
- **Collection definition**: an app's statement of what one kind's rows hold, `collection<Note>()`. Type-only: it types appliers and the React hooks; the server still validates (D17).
- **Sync status**: online, the commands the server has not answered, and the syncing tab's last round error. Every tab has one; followers hear the error from the leader.
