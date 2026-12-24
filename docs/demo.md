# One-button pizza presentation

Open the [hosted demo on Render](https://tomato-parvvvv.onrender.com/demo), or run `npm run dev` and open [the local demo](http://127.0.0.1:3000/demo). Click **Run pizza demo**. Both versions use the server's Neon, Gemini and mock payment configuration. The runner creates a fresh test order on every click.

## Follow the code

| File | What happens |
| --- | --- |
| `server.ts` | Registers the demo locally or on a Render deployment that has evaluation mode enabled. Allows up to 6.5 seconds for Gemini when the demo is enabled. |
| `src/demo.ts` | Serves the HTML. Accepts a run only from the configured page origin and requires evaluation mode. Launches the existing simulator for one pizza and sends its events back as newline-delimited JSON. Runs one demo at a time. On Render, it allows up to six starts in a rolling ten-minute window per process. It stops the runner if the connection closes or the timer expires. |
| `simulate.mjs` | Calls the normal Tomato endpoints with the test actors and a signed mock payment. Sends GPS readings and reads the customer's server-sent tracking events. Asks support before dispatch, after pickup and after delivery. `--json` lets the page consume the same results the terminal demo displays. |
| `demo.html` | Runs the request on click, reads each streamed line and updates the timeline, tracking card and support answers. Displays an error if the run stops. The icons identify stages. The stages light up after API calls and tracking updates succeed. |

The runner simulates the rider's movements by submitting coordinates through the rider API. Tomato calculates and streams the ETA. Support labels show `Gemini` when Gemini selects a tool and `Local fallback` when the API handles selection locally. Either path reads the order from Neon. The browser receives presentation events and never receives the actor tokens, webhook signature, database connection string or Gemini API key.
