# Day 4 • Follow your pizza in real time

You and another customer each order two pizzas. Priya gets both orders if she has two slots and neither delivery would take over five extra minutes. Priya sees the sequence of stops. You see your own order, her GPS point and the estimated time remaining. When she delivers your pizzas the connection ends.

## Trace a moving rider

1. Priya’s phone sends a point through the Day 3 location endpoint. Neon replaces her previous point.
2. One shared timer reads the latest state of all watched orders. A PostGIS function calculates the remaining travel time.
3. The API sends an SSE event when the state changes. SSE stands for server-sent events. The customer opens one HTTP connection and Tomato can send many updates through it.
4. If Priya stops sending points for 60 seconds, the customer sees null for location and ETA. Her assignment stays in place. A fresh point restores tracking.

Open the files beside this guide. The numbers are source lines. Blank lines group ideas. Closing braces, parentheses and SQL END lines finish the matching block.

## src/app.ts and src/riders.ts • Connecting the routes

- **app.ts 7–8** import the request counter and tracking code. **38–39** attach the counter before registering the tracking and other API endpoints.
- **riders.ts 44–46** add GET route, describe its ID and require the same rider as the token. **47–48** ask for a plan using the rider’s current point. **49** use an assigned order to calculate a trip with confirmed orders only. **50–51** select active jobs and require fresh GPS. Either active job gives the shared sequence, so take one row.
- **52–53** use the requested rider ID as a separate SQL value and return the stops, or an empty list. Each step gives the action, order ID and seconds from now. The assigned rider can read that order for its delivery coordinates.

## src/tracking.ts • M5

- **1–3** describe Fastify, Node’s open HTTP response and our database query. **4** reuse the error helper.
- **6–11** each open stream remembers the order ID, response connection, login expiry and last message sent.
- **13–14** select the order, current stage, rider and timestamp of the last GPS point.
- **15–17** turn a fresh PostGIS point into latitude and longitude. Y means latitude. X means longitude. A missing or old point yields null.
- **18–21** set delivery time left to zero on completion. For an active trip with fresh GPS, read the route estimate. Otherwise the estimate is unknown.
- **22–24** keep the order even if it has no matching location. Show coordinates only on active trips. Match the requested list of order IDs.
- **26–28** get the open connection. End it if the token expires or a slow reader has filled the output buffer.
- **29–32** convert the row to JSON. If the text changed, remember and send it. Two newline characters mark the end of one event.
- **34** close the stream after sending the final delivery or cancellation.
- **37–40** create the set of listeners and a flag to prevent two reads running together.
- **41–44** start a timer. Skip an empty or busy round. Copy the current listeners so new subscribers start cleanly.
- **45–48** collect unique order IDs, read them together, then make a lookup by ID.
- **49–51** match each connection to its own result. Check it is still connected before sending.
- **53–56** close affected streams on a failed read and clear the busy flag even after errors.
- **58** schedule checks every 750 milliseconds. **59–61** send a comment every 15 seconds to keep quiet connections open.
- **62–66** on shutdown stop both timers and end all streams.
- **68–74** register GET tracking. Swagger describes the bearer token, response and UUID in the address.
- **75–79** verify the token, read the ID and require a customer. The first query includes the buyer ID. A different buyer receives 404.
- **80–82** stop if the browser has left. Take control of the HTTP connection to keep sending messages.
- **83–87** return HTTP 200, identify the event stream, discourage caching and tell proxies to forward data immediately.
- **88–91** convert token expiry to milliseconds, save the listener, remove it on disconnect and send the initial snapshot. Reconnecting repeats this process.

## src/limits.ts • Bonus request limits

- **1–2** import the app type and error helper. **4–6** start a per-process counter table with a ten-second window.
- **7–10** inspect the matched API route before processing it. Leave documentation and health checks outside these counters.
- **11–13** clear expired counts and set the next reset time.
- **15–18** start with the caller’s network address. For requests with a login pass, verify it and use the actor ID.
- **20** combine caller, HTTP method and route pattern, so changing a URL ID cannot create a fresh allowance for the same actor.
- **21–23** allow 12 GPS requests or 300 other requests per route per window. Increment the matching count. A normal rider sends around two pings per window.
- **24–26** return the remaining wait in seconds and HTTP 429 if the count is too high. Each Render process has its own counters.

## migrations/003.sql • Route planning and surge

The [original Day 3 guide](day3.md) covers the queue and locks. Day 4 extends the same startup SQL file. The named views and functions can be refreshed while preserving order history.

- **30–35** each occupied slot now also identifies its order and whether the rider has accepted it. Dispatch counts reservations while customer ETAs use confirmed trips.
- **42–46** estimate each leg using distance in metres × 1.25 for indirect streets, divided by 25 km/h converted to metres per second. Round up and allow 30 seconds per stop. This is an estimate without live road traffic.
- **48–52** start the route planner. Inputs are rider, target order and whether pending offers count. Outputs are this customer’s remaining seconds, the largest additional delay and the sequence of stops.
- **53–58** reserve space for the starting point, order being read, IDs, points, solo travel times and number of orders.
- **59–67** store possible paths, current path, stop, previous point, elapsed time, arrivals, added delay, best finish time and list of actions.
- **69–70** get the rider’s location. Stop if unavailable. **71–78** read the target and other relevant orders with their restaurants. Sort by ID so either customer gets the same trip order.
- **79–83** count jobs, limit each route to two, record IDs, convert destinations into GPS points and stop if a point is missing.
- **84–89** if the food is already on the bike, calculate the direct journey. Otherwise add the journey to the restaurant and then to the customer. This gives a fair solo comparison from the same starting point.
- **92–96** a single pizza has a pickup and delivery. Two pizzas have six valid sequences. Stop 1 collects order A, 2 collects B, 3 delivers A and 4 delivers B.
- **97–101** try each sequence from the same rider position, reset the elapsed time and clear the previous list of actions.
- **102–105** skip completed pickups. Add time to reach the next stop, remember the new point and record arrival times for deliveries.
- **106–108** attach each action to the right order using the odd or even stop number. Store seconds from the start.
- **109** compare both arrivals with their solo trips. Keep the larger delay, with zero as the minimum.
- **110–115** prefer routes within 300 seconds, then earliest finish, then smaller delay. Save the winning total, customer ETA, maximum delay and rider sequence. If travel conditions change later, the rider can still see an estimated route.
- **116–120** after trying all routes, return the best one.
- **122–131** start the worker round and record extra variables for demand, available space and search radius.
- **132–138** claim up to 16 due jobs, prioritizing older ready food. Skip locked rows and close previous expired tickets.
- **140–143** count nearby due jobs within 3 km of the kitchen. **144–148** add up open slots of fresh nearby riders, allowing up to two stops for distinct orders per rider.
- **149–152** expand to 8 km for a shortage of at least eight slots or a 15-second wait. Use 5 km for a shortage of three or a five-second wait. Otherwise start at 3 km.
- **154–161** get candidates, count occupied capacity, and check freshness, radius and remaining room.
- **162–166** for riders already carrying or considering an order, check whether the pair works. Prefer untried, nearer riders and lock the chosen rider.
- **168–176** check capacity and the route again after locking. Give the rider 30 seconds or retry a missing match in one second. Save this deadline.
- **177–180** return the number of jobs examined.
- **182–200** keep the Day 3 ownership, retry and order-lock rules. Lock the rider and take the decision time.
- **201–209** check expiry, capacity and GPS. Recalculate the pair because Priya may have moved or picked up another order. If the extra delay now exceeds five minutes, release the offer and requeue the order.
- **210–214** confirm the ticket and assignment together and return the order ID.

## simulate.mjs • The first moving-rider exercise

- **1–3** load checks, payment signing, unique IDs and a pause between location updates. **5–7** choose the public API and verify the private test key is available.
- **8–15** send a request with the actor’s token and JSON when needed. Read failures before decoding the reply.
- **18–21** choose a synthetic location to avoid old test riders and create two buyers, a kitchen and a rider. **22–24** build shortcuts for location and status changes.
- **26–30** create each paid-test cart using two pizzas, nearby drop-offs and separate retry keys.
- **31–36** construct the event, get the time, sign the exact JSON, confirm payment and let the kitchen accept. Return each ID.
- **39–43** watch the first buyer’s order with a timeout. **44–49** collect updates and join pieces of text arriving over the network. Save incomplete lines for the next piece.
- **50–56** skip comments, read JSON, verify identity and privacy, record the update and print status, latitude and ETA.
- **59–61** require a final delivery and at least two movement updates showing a smaller ETA.
- **64–67** prepare both orders together, ping the starting location, start tracking and mark both READY.
- **68–77** look for both offers, check they belong to this exercise and accept them. Wait half a second between attempts.
- **79–82** confirm four planned stops, display the actions and pick up both orders.
- **83–88** simulate two movements five seconds apart, leave time for the final point and deliver both orders.
- **89–91** report any stream failure before announcing success.

## test/day4.test.ts • What the checks prove

- **1–9** import the test, database and API tools. Generate temporary signing keys and format login passes.
- **11–19** verify the stream format, decode received pieces and yield complete order events.
- **24–33** create an isolated Neon test area and a temporary HTTP server. Create two customers and a rider.
- **34–38** define how to update the rider and read the route. **39–45** insert two ready orders and find the first buyer’s order.
- **46–51** block the wrong buyer and the rider. Check that the owner sees no ETA before assignment.
- **52–61** report location, run dispatch and accept both tickets. **62–66** verify the rider and ETA, keep the route private and confirm four stops.
- **67–73** cancel one customer’s order, check that two stops remain and pick up the other pizza.
- **74–79** wait for pickup and move closer. Check that coordinates change and remaining seconds fall.
- **80–85** simulate 61 seconds of silence, check both values disappear and restore a fresh GPS point.
- **86–91** deliver, verify zero remaining seconds, check the stream ends and reconnect to read the final state.
- **94–103** create a rider about 4.4 km from the kitchen. **104–113** try opposite destinations. First neither qualifies. After six seconds the wider search finds the rider but the long detour prevents a second offer.
- **114–122** move the rider beyond 5 km and add nine jobs. Demand immediately opens the widest radius and fills two slots.
- **125–137** send 12 valid pings, check the next returns 429 and a retry time, then verify a different rider can still report.
- **140–149** start at the equator with one rider and kitchen. **150–159** place destinations on opposite sides. Adjust distance to produce 299, 300 and 301 seconds of extra time, including handoffs.
- **160–167** verify that the first two pairs fit and the last fails. Compare the route’s actual delay with each expected number. Retire each case before the next.
- **171–185** create a fresh rider and two compatible trips. **186–191** accept one, collect its food and move away from the kitchen.
- **192–194** check the now unsuitable second ticket is rejected and only the confirmed delivery occupies capacity.
- **test/day3.test.ts** the three order fixtures now supply real delivery coordinates, so the route planner can calculate a trip from each one.

## Walkthrough practice

Why is the first ETA missing? How does the server protect the other customer’s address? If two riders are available, why can the more distant one be a better match? What does the service do if the delivery adds exactly five minutes?
