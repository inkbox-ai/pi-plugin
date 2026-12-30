# Changelog

## [0.7.50]

Require Inkbox SDK 0.7.67 for consistent SMS consent errors and model selection.

## [0.7.49]

- Keep the original reply address for reminders scheduled from a direct email. Keep model selection separate across concurrent chat turns.

## 0.7.48 (unreleased)

- Recognize a threaded sender-only response to a group email and avoid an additional automatic reply.
- Preserve the full sender address and Message-ID in email prompts. A direct reply to the current message also suppresses automatic delivery.
- Retry a corrected email after a confirmed rejection. An uncertain send still suppresses automatic follow-ups.

## [0.7.47]

- Skip the automatic email reply when Pi already sent a reply to the same conversation and recipients during the turn.

## [0.7.46]

- Handle delivery feedback and iMessage reactions in isolated turns bound to the original conversation.
- Keep hosted conversation history separate from the live request and support scoped replies in isolated turns.

## [0.7.45]

- Guide Pi to use durable schedules for reminders in Chat and incoming messages, including short delays. Refresh the time on each turn and account for tool availability and outbound restrictions.

## [0.7.44]

- `inkbox_remote_tools` and `inkbox_remote_call` reach every operation in the identity's Inkbox tool catalog, not only those with a local counterpart. An operation with a local counterpart follows that tool's enable setting. Any other operation follows the group its name belongs to (for example, `inkbox_slack_*` follows `slack`), or the `remote` group when it belongs to none; Slack operations also need `slackEnabled`. Remote operations that mark email or texts read stay off until the matching local tool is enabled.
- Remote operations the catalog marks read-only run without a question. Remote email, SMS, iMessage and WhatsApp sends are checked against `outbound.allowedRecipients` and approved per recipient; an iMessage or WhatsApp send to a `conversation_id`, and any other remote write, is refused while an allowlist is set.
- Remote conversation and correspondence reads (`inkbox_conversations_list`, `inkbox_conversation_get`, `inkbox_contact_correspondence_list`) cover only channels whose groups are enabled, with calls following `calls` and Slack also needing `slackEnabled`. A read that names no channel needs every channel it would cover enabled.
- Add `INKBOX_REMOTE_TOOLS_EXCLUDE` (`remoteToolsExclude` for an embedded runtime): a comma-separated list of remote operations to remove from the catalog and refuse.
- A messaging turn or agent task whose model call is refused for an account reason the model gateway names (`included_credits_unavailable`, `included_credits_exhausted`, `spending_limit_reached`, `model_capacity_reserved`, `customer_model_key_rejected` or `customer_credits_exhausted`) is no longer retried and then dropped silently. The sender gets the Inkbox SDK's reply for that reason once, an agent task fails with it, and the delivery still ends `failed` with its model failure code. Rate limits, outages and other model errors are unchanged: retried, then recorded as failed with nothing sent, and provider error text is never sent.
- Build against Inkbox SDK 0.7.54 for `modelRefusalReply`.
- `yolo` now also covers external events: an `inbound.received` agent turn runs with every tool instead of none. Such a turn is never run again after it started; a failure is reported against the delivery.

## [0.7.43]

- Route `computer.*` events about the agent's own computers to one session per computer, keyed by its computer ID. Repeat events share history and never mix into a contact's conversation. These turns run unattended and send no reply.
- Add a hosted mode to `startGateway`: `localDelivery` listens on loopback only with no tunnel, `subscriptionsManagedExternally` leaves webhook subscriptions alone, and `admitVerified` hands each signed event to the delivery owner. The returned gateway adds `dispatchVerified`, `eventState`, `quarantineDelivery`, `activity` and `ready`. A delivery is pending until its turn is answered, including a call report's follow-up, and a turn the model provider refused fails with `model_auth_failed`, `model_quota_exceeded` or `model_unavailable`. `loadConfig` reads `INKBOX_DELIVERY_MODE=local`. With `localDelivery`, the gateway starts without the identity's own webhook signing key, since the hosting platform signs each delivery.
- Add `writeManagedModels`, which adds a model gateway to Pi's `models.json` as a custom provider for OpenAI or Anthropic models and selects one as Pi's default. OpenAI models send every tool with an explicit `strict` flag.
- Add `createChatHost`, which runs chat turns with start, poll, respond and cancel in one long-lived Pi RPC process instead of a Pi process per turn.
- `inkbox-pi doctor` and `inkbox_doctor` report the hosting platform's runtime status when `INKBOX_HOSTED_MODE=1`; `hostedDiagnostics` returns the same checks.
- Classify model quota and availability failures of gateway turns as well as credential failures.
- Ship `pnpm-lock.yaml` and a `build` script. Tests now include native host contract tests against Pi 1.6.0 and a smoke test of the packed hosted runtime.

## [0.7.42]

- Add native Pi messaging tools and skills backed by Inkbox SDK 0.7.42.
- Connect an existing identity or create one with guided setup.
- Receive signed messages in a foreground or background gateway and resume the corresponding Pi conversation.
- Run every messaging turn and agent-to-agent task in the project directory with Pi's own tools and the configured Inkbox tools. Context files and skills load, and the reply is delivered to the originating conversation.
- Ask the person in the conversation before a Pi tool outside the read-only defaults runs, and before an outbound Inkbox send when `outbound.approval` is `ask`. They answer with a short reply: allow once, always allow for the session, or decline. Turns with nobody to ask, such as agent-to-agent tasks, run no Pi tool and keep the Inkbox tools that need no confirmation.
- Add phone calls through Inkbox’s call agent: `inkbox_place_call`, `inkbox_list_calls` and `inkbox_list_call_transcripts`, call answering during setup, and a finished-call report that Pi follows up. A call from someone, or to the person who asked for it, is followed up on the line the call used (SMS for the phone number, iMessage for an iMessage line), with replies and approvals handled there. The report of a call to anyone else goes back to the person who asked, in their conversation.
- Add `yolo` (`INKBOX_PI_YOLO`): run every tool in every messaging turn without asking. Setup asks, defaulting to no.
- Add `autoApproveInkboxTools` (`INKBOX_PI_AUTO_APPROVE_INKBOX_TOOLS`): run Inkbox tools without the per-send question while Pi’s own command and file tools keep asking. Setup asks, defaulting to yes; unattended setup turns it on unless a choice was saved.
- Tell the agent who it is talking to: each incoming message carries a routing tag with the channel, sender and resolved contact, followed by the contact's memories when available.
- Keep one session per known contact across email, SMS, iMessage and WhatsApp. Groups, Slack, agent-to-agent tasks and unknown senders keep a session per conversation.
- Retry a turn that never started in Pi, and never rerun one that was interrupted after it started, since it may already have acted.
- Surface failed or unconfirmed replies on the next turn without waking Pi or sending a duplicate.
