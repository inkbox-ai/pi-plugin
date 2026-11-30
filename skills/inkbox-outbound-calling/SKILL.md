---
name: inkbox-outbound-calling
description: Place a phone call from the Inkbox identity and handle its result.
---

**Calls are conducted by Inkbox's call agent.** `inkbox_place_call` starts the call and hands it a task; you do not speak on the call yourself.

- Write a concrete `purpose`: who is being called, the outcome wanted, and the facts needed to get there. The call agent knows only what the purpose, `openingMessage` and `context` tell it.
- Use an E.164 `toNumber`. Take it from the routing tag or a contact lookup; never guess a number.
- Leave `origination` out to call from your own number, or from your iMessage line when you have no number. To call someone on the iMessage line you already message them on, pass `"dedicated_imessage_number"` or `"shared_imessage_number"`, whichever `inkbox_whoami` shows you have; a shared iMessage line only reaches people already connected to you over iMessage.
- A placed call is not a completed call. Say the call was started, not that it succeeded. With the gateway running, the result arrives later as a finished-call report with the outcome and transcript; otherwise read it with `inkbox_list_calls` and `inkbox_list_call_transcripts`.
- When you call someone on another person's behalf, the report comes back to the person who asked, and your reply to it goes to them, not to the person you called.
- If the call is rejected, report the reason. Do not retry with a different number or line unless asked.
