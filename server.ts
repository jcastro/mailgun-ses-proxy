import dotenv from 'dotenv'
dotenv.config()

import { createServer, IncomingMessage, ServerResponse } from "http"
import next from "next"
import logger from "./lib/core/logger"

import { processNewsletterEventsQueue, processNewsletterQueue, processSystemEventsQueue } from "./service/background-process"

const port = parseInt(process.env.PORT || "3000")
const dev = process.env.NODE_ENV !== "production"

const app = next({ dev })
const handle = app.getRequestHandler()

const handler = (req: IncomingMessage, res: ServerResponse) => {
    const baseURL = `http://${req.headers.host || 'localhost'}`
    const parsedUrl = new URL(req.url!, baseURL)
    handle(req, res, {
        pathname: parsedUrl.pathname,
        query: Object.fromEntries(parsedUrl.searchParams)
    } as any)
}

app.prepare().then(() => {
    const server = createServer(handler).listen(port)
    const stop = new AbortController()
    const workers: Promise<void>[] = []
    const shutdown = async (code: number) => {
        if (stop.signal.aborted) return
        stop.abort()
        const deadline = setTimeout(() => process.exit(1), 25_000)
        deadline.unref()
        const closed = new Promise<void>(resolve => { server.close(() => resolve()) })
        await Promise.allSettled([...workers, closed])
        await app.close()
        process.exit(code)
    }
    for (const signal of ["SIGINT", "SIGTERM"]) {
        process.once(signal, () => { void shutdown(0) })
    }
    const type = dev ? "development" : process.env.NODE_ENV
    logger.info(`> Server listening at http://localhost:${port} as ${type}`)

    const startBackgroundWorker = (
        name: string,
        queueUrl: string | undefined,
        worker: (signal: AbortSignal) => Promise<void>,
        options: { required?: boolean } = { required: true }
    ) => {
        if (!queueUrl) {
            const log = options.required === false ? logger.info.bind(logger) : logger.warn.bind(logger)
            log({ name }, "Skipping SQS worker because no queue URL is configured")
            return
        }

        const work = worker(stop.signal)
        workers.push(work)
        void work.catch((err) => logger.error({ err, name }, "Queue crashed"))
            .then(() => shutdown(1))
    }

    // Process only the queues configured for this deployment.
    startBackgroundWorker("newsletter", process.env.NEWSLETTER_QUEUE, processNewsletterQueue)
    startBackgroundWorker("newsletter events", process.env.NEWSLETTER_NOTIFICATION_QUEUE, processNewsletterEventsQueue)
    startBackgroundWorker("system events", process.env.TRANSACTIONAL_NOTIFICATION_QUEUE, processSystemEventsQueue, { required: false })

}).catch((e) => { logger.error(e, "stopping the server."); process.exit(1) })
