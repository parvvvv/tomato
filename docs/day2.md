# Day 2 • Follow two pizzas through Tomato

A customer orders two ₹150 pizzas. Their phone sends the order twice. PostgreSQL returns one ID because both requests carry the same key. The restaurant sees PLACED. The mock provider signs a message for 30000 paise. Tomato records payment and the restaurant can now accept, then mark the pizzas ready.

Open the file beside these notes in Antigravity. Each number is a source line at the Day 2 commit. Blank lines separate ideas. Closing braces and parentheses finish the block above them. SQL $1, $2 and so on mean values supplied separately in order, so customer text stays data.

## Connecting the pieces • M1, M2 and M6

- **.env.example L5** names the shared secret. The mock provider signs messages with it and the server checks them. Set the value privately in .env and Render.
- **server.ts L8–10** read the secret, stop if it is missing, then pass the query function, login key, evaluation switch and payment key into the app. The login key and payment key serve different purposes.
- **server.ts L11–14** visit the two setup files in order, read each as text and wait for PostgreSQL to finish before starting the listener.
- **src/app.ts L7–8** bring in the order and payment functions. **L10** accepts the payment key. Day 1 tests can build a smaller app without it.
- **src/app.ts L48–50** add the order routes, put the payment route inside its own Fastify plugin and return the app. Only this plugin needs the original message bytes.
- **src/actors.ts L4** tells TypeScript a database answer has a list called rows. **test/day1.test.ts L13** supplies an empty list when testing without a database.
- **README.md** provides the exercise. The actor setup creates the people, checkout creates the order, the terminal plays the mock provider and the restaurant changes the status.

## migrations/002.sql • What Neon remembers

1. Create the orders table once.
2. Give each order a unique ID automatically.
3. Link the buyer to an existing actor.
4. Link the kitchen to an existing actor.
5. Leave room for the rider assigned later.
6. Remember the checkout key sent by the phone.
7. Block a second order for that customer and key. Other customers may use the same key.
8. Store the item list as searchable JSON.
9. Store the destination coordinates.
10. Require a positive total in paise.
11. Start every order at PLACED.
12. Allow only known status names.
13. A payment event ID can appear on just one order.
14. Leave payment time empty until payment arrives.
15. Save creation time for timing and support.
16. Save kitchen finish time when ready.
17. Require event ID and payment time together.
18. Only PLACED and CANCELLED may be unpaid.
19. Pickup and delivery require a rider.
20. Finish the table definition.

## src/orders.ts • M2 and permissions

- **1–2** Load the types for Fastify and the database function. Types help the editor catch errors.
- **4** The verified token contains a subject (actor ID) and role. **5** The URL contains the order ID.
- **6–10** Checkout groups the restaurant ID (7), list of food with quantity and unit price (8), and destination (9).
- **12** Describe a UUID, the ID format. **13** Require it in the path. **14** Tell Swagger to send the bearer token.
- **15–18** Define the body, reject missing or extra fields, open the allowed fields and validate the restaurant ID.
- **19–23** Require 1–100 items. Each must have exactly the three listed fields.
- **24** Require a nonblank name up to 120 characters. **25** Limit each quantity to 1–100. **26** Require whole paise up to 10000000 per unit.
- **30–32** Validate a destination with both coordinates. **33** Check latitude. **34** Check longitude.
- **39–41** Require a nonblank checkout key up to 200 characters. Fastify normalizes header names to lowercase.
- **43** Choose public response fields. Convert the payment timestamp into a simple paid flag.
- **45–46** Stop the request with a status and reason. Day 1’s error handler adds the request ID.
- **49–50** Register checkout with its validation rules. **51** Verify the token. **52** Only customers may buy.
- **53** Read the cart. **54** Multiply quantity by price and add each line, starting at zero. **55** Reject totals too large for PostgreSQL’s integer column.
- **56** Read the retry key. **57–58** Start one database command listing the columns to save.
- **59** Only insert for an existing restaurant. **60** When the same buyer retries, write the same key back so the database can return the existing row safely even under simultaneous requests.
- **61–62** Require the same restaurant, items and destination before returning a retry. JSON object key order can differ. Array order matters.
- **63** Ask for the public fields. **64** Bind the six values. Turn the array into JSON so the driver sends one JSON list.
- **65** Send the saved order. **66** If nothing came back, check the restaurant. **67** Report missing restaurant. **68** Otherwise report changed input on the same key.
- **71** Register the read route. **72** Check the token. **73** Find the requested row. **74** Take its first result. **75** Return 404 if absent.
- **76** Admins may read any order. For a customer, restaurant or rider, match the corresponding ID on that order. **77** Send the permitted result.
- **80** List possible requested changes. **81** Accept only a status field. **82–84** Attach those rules to the status route.
- **85** Verify the caller. **86** Read the requested step. **87** Get the order ID.
- **88–91** Change the status and stamp READY time in one command only when the current row passes the following rules. PostgreSQL checks the row again after a competing writer finishes.
- **92** Match the restaurant. **93** Require payment and PLACED before acceptance. **94** Require ACCEPTED before READY.
- **95** Match the assigned rider. **96** Allow pickup from READY. **97** Allow delivery from PICKED_UP.
- **98** Check cancellation separately. **99** The customer can cancel their own PLACED order. **100–101** The restaurant or admin can cancel through READY.
- **102** Return the updated fields. **103** Supply ID, next step, role and actor ID. **104** Send a successful result.
- **105–107** If nothing changed, look up the participants and check for a missing order.
- **108** Check ownership. **109–111** Decide who could request this action. **112** Return 403 for the wrong actor. **113** Return 409 for a blocked step or missing payment.

## src/payments.ts • M6

- **1** Load Node’s message signing and comparison tools. **2–3** Describe the server, request and database function. **4** Reuse the order error helper.
- **6** Describe one provider message. **7–9** Require the event ID, event type and data. **10** Bound the ID and reject blanks. **11** Accept only successful payments.
- **12–14** Require the order ID and amount inside data. **15** Validate the ID format. **16** Require a positive whole amount in the supported range.
- **22** Receive a private Fastify plugin, database access and provider secret. **23–25** Replace ordinary body parsing here so we can check every original byte, including spaces.
- **26** Read X-Signature. **27** Extract the ten-digit time and 64 hexadecimal signature characters. **28** Reject malformed times and messages more than five minutes away in either direction.
- **29** Sign the timestamp, a dot and the raw message using the shared secret. **30** Compare equal-length signatures using Node’s timing-safe comparison.
- **31–34** Decode the verified message as JSON. Bad JSON produces a 400 response.
- **37** Describe the required header. **38** Attach the route and validation. **39** Take the event ID and data.
- **40–42** Save the event and payment time together. **43** Require the exact amount and an unpaid order. The first matching update wins.
- **44** Flag a payment received after cancellation for review. The status stays cancelled. **45** Supply order ID, event ID and amount. **46** Return success.
- **47–49** PostgreSQL code 23505 means a unique value was reused. Reject that event and pass unexpected failures to the normal error handler.
- **51** Look up the total after a failed update. **52** Missing order gives 404. **53** Wrong amount gives 400. **54** An already paid order gives 409.

## test/day2.test.ts • Proving the rules on Neon

- **1–6** Import comparisons, signing and randomness, file reading, the test runner, PostgreSQL connections and the real API builder, in that order.
- **8–12** Name the test, require Neon, generate a private schema name, open a pool of up to four connections and create the test namespace. Parallel connections can compete for the same order.
- **13–18** After the test, delete just the randomly named test schema and close the pool even if cleanup fails.
- **20–26** Borrow a connection, point it at the test tables, run the command and always return the connection. The public schema supplies PostGIS functions.
- **29–31** Enable PostGIS once and run both migration files in the test namespace.
- **33–35** Create temporary provider and login secrets, enable evaluation and arrange server cleanup.
- **36–39** Set coordinates and request separate actors so we can check other people’s access. **41–43** Confirm success, collect actors and format bearer tokens.
- **44** Two pizzas at ₹150 each. **45–46** Send checkout with a chosen key, cart and buyer. **48–49** Omit the key and expect a rejection.
- **50** Start six checkouts together. **51–53** Read the first ID and require the same successful ID from all six. **54** Confirm 30000 paise.
- **55** Reject empty carts. **56** Reject key reuse with a changed address. **57** A rider cannot buy. **58–59** Another customer can reuse the same key and gets a distinct order.
- **60–63** Build helpers for reads and status changes. Defaults point to the first customer, kitchen and order.
- **65** Block another buyer. **66** Check the order begins unpaid. **67** Block early acceptance. **68** Block a different kitchen.
- **69** Allow variations in event ID, order, amount, time and extra bytes. **70** Use indented JSON to test exact spacing. **71** Choose the timestamp. **72** Sign the exact string. **73–75** Send the message with the signature header.
- **78** Adding a space after signing must fail. **79** Reject six-minute-old messages. **80** Reject a one-paisa payment for a ₹300 order.
- **81–82** Send two identical payments together and require one success and one conflict. **83** A new event cannot pay twice. **84** An old event cannot pay a different order.
- **85–87** Reject skipping acceptance, allow paid acceptance, then block buyer cancellation. **88–90** Race two READY requests, require one winner and verify the saved status.
- **91** Reject an unassigned rider. **92** Simulate tomorrow’s assignment in the test schema. **93–95** Allow pickup, reject cancellation after pickup and allow delivery.
- **96–98** Cancel the other order, record its late payment for review and verify the kitchen cannot reopen it.

## Rehearse

Why can the same key work for two customers? Why must payment use the original bytes? What prevents two READY requests from succeeding? Trace each answer to a database condition or signature check above.
