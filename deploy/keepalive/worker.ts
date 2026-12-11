// Keeps the free Render instance of Igris awake: Render sleeps a free service after 15 minutes
// without traffic, so this Worker visits it every 10 minutes on a Cron Trigger.

const TARGET = "https://igris-09i5.onrender.com/api/status";

export default {
  async scheduled(_event: ScheduledController, _env: unknown, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      fetch(TARGET, { headers: { "user-agent": "igris-keepalive" } }).then(
        (res) => console.log(`keepalive ${res.status}`),
        (err: Error) => console.error(`keepalive failed: ${err.message}`),
      ),
    );
  },
  // Visiting the Worker itself just says what it does; the work happens on the schedule.
  async fetch(): Promise<Response> {
    return new Response(`Pings ${TARGET} every 10 minutes.\n`);
  },
};
