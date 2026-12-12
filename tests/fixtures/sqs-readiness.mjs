// Loopback-only queue for the Docker smoke test. Never delivers real messages.
import { createServer } from "node:http"

let online = true
let polls = 0
createServer((req, res) => {
    req.resume()
    if (req.url === "/offline" || req.url === "/online") {
        online = req.url === "/online"
        res.writeHead(polls ? 200 : 409).end()
        return
    }
    res.setHeader("Content-Type", "application/x-amz-json-1.0")
    if (!req.headers["x-amz-target"]?.endsWith(".ReceiveMessage")) {
        res.writeHead(400).end("{}")
        return
    }
    polls++
    setTimeout(() => {
        if (online) res.end('{"Messages":[]}')
        else res.writeHead(403).end('{"__type":"AccessDeniedException","message":"test outage"}')
    }, 500)
}).listen(4321, "127.0.0.1")
