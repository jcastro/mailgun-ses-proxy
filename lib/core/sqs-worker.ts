import { 
    Message, 
    ReceiveMessageCommand, 
    DeleteMessageBatchCommand,
    MessageSystemAttributeName,
} from "@aws-sdk/client-sqs"
import { sqsClient } from "@/service/aws/awsHelper"
import logger from "./logger"
import { trackWorker } from "./worker-health"

const log = logger.child({ module: "sqs-worker" })

export type WorkerHandlerResult = "delete" | "retry" | void

interface WorkerConfig {
    name: string
    queueUrl: string
    visibilityTimeout?: number
    waitTimeSeconds?: number
    pollTimeoutSeconds?: number
    receiveBatchSize?: number
    messageAttributeNames?: string[]
    systemAttributeNames?: MessageSystemAttributeName[]
    maxPolls?: number
    signal?: AbortSignal
    handler: (message: Message) => Promise<WorkerHandlerResult>
}

function clampReceiveBatchSize(value: unknown) {
    const parsed = Number(value)
    if (!Number.isFinite(parsed)) return 10
    return Math.min(10, Math.max(1, Math.floor(parsed)))
}

function getPositiveNumber(value: unknown, fallback: number) {
    const parsed = Number(value)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

function shouldDeleteMessage(result: WorkerHandlerResult) {
    return result !== "retry"
}

async function deleteMessages(name: string, queueUrl: string, messages: Message[], timeoutMs: number) {
    const entries = messages
        .filter((message) => message.ReceiptHandle)
        .map((message, index) => ({
            Id: String(index),
            ReceiptHandle: message.ReceiptHandle!,
        }))

    if (!entries.length) return true

    const response = await sqsClient().send(new DeleteMessageBatchCommand({
        QueueUrl: queueUrl,
        Entries: entries,
    }), { abortSignal: AbortSignal.timeout(timeoutMs) })

    if (response.Failed?.length) {
        log.error({ name, failed: response.Failed.length }, "Some SQS messages could not be deleted")
        return false
    }
    return true
}

/**
 * Starts a long-polling SQS worker.
 * Handles polling, error logging, and batched deletion upon successful processing.
 */
export async function startWorker(config: WorkerConfig) {
    const { 
        name, 
        queueUrl, 
        visibilityTimeout = 30, 
        waitTimeSeconds = 20, 
        pollTimeoutSeconds = getPositiveNumber(
            process.env.SQS_POLL_TIMEOUT_SECONDS,
            Math.max(waitTimeSeconds + 15, 30)
        ),
        receiveBatchSize = 10,
        messageAttributeNames = [],
        systemAttributeNames = [MessageSystemAttributeName.ApproximateReceiveCount],
        maxPolls = Number.POSITIVE_INFINITY,
        handler 
    } = config

    if (!queueUrl) {
        log.error({ name }, "Queue URL is missing, worker cannot start")
        return
    }

    const health = trackWorker(name, pollTimeoutSeconds, visibilityTimeout)
    log.info({ name }, "Starting SQS worker")

    const client = sqsClient()
    const input = {
        QueueUrl: queueUrl,
        ...(messageAttributeNames.length ? { MessageAttributeNames: messageAttributeNames } : {}),
        ...(systemAttributeNames.length ? { MessageSystemAttributeNames: systemAttributeNames } : {}),
        MaxNumberOfMessages: clampReceiveBatchSize(receiveBatchSize),
        VisibilityTimeout: visibilityTimeout,
        WaitTimeSeconds: waitTimeSeconds,
    }

    let pollCount = 0

    while (pollCount < maxPolls && !config.signal?.aborted) {
        pollCount++
        health.polling()
        const controller = new AbortController()
        const cancelPoll = () => controller.abort()
        config.signal?.addEventListener("abort", cancelPoll, { once: true })
        const timeout = setTimeout(() => controller.abort(), pollTimeoutSeconds * 1000)
        timeout.unref?.()

        try {
            const receiveCommand = new ReceiveMessageCommand(input)
            const { Messages } = await client.send(receiveCommand, {
                abortSignal: controller.signal,
            })
            
            clearTimeout(timeout)
            if (!Messages?.length) {
                health.complete(true)
                continue
            }

            const processedMessages: Message[] = []
            let errors = 0
            let retries = 0
            for (const message of Messages) {
                if (config.signal?.aborted) break
                health.processing()
                try {
                    const result = await handler(message)
                    if (shouldDeleteMessage(result)) processedMessages.push(message)
                    else retries++
                } catch (error) {
                    errors++
                    log.error({ name, messageId: message.MessageId, err: error }, "Error processing message")
                }
            }

            health.polling()
            const deleted = await deleteMessages(name, queueUrl, processedMessages, Math.ceil(pollTimeoutSeconds * 1000))
            health.complete(deleted)
            // Event handlers return retry while waiting for an earlier SES write.
            // The sender returns retry on processing failures, including failed reads.
            if (deleted && processedMessages.length) {
                health.progress(true)
            } else if (errors || !deleted || (retries && name === "newsletter-sender")) {
                const stalled = health.progress(false)
                log.warn({ name, stalled, retries, errors, deleted }, "SQS poll made no progress")
            }
        } catch (error) {
            if (config.signal?.aborted) return
            health.complete(false)
            const isAbortError = error instanceof Error && error.name === "AbortError"
            if (isAbortError) {
                log.warn({ name, pollTimeoutSeconds }, "SQS request timed out, retrying")
            } else {
                log.error({ name, err: error }, "SQS request failed")
            }
            // exponential backoff or simple delay on polling error
            await new Promise(resolve => { setTimeout(resolve, 5000) })
        } finally {
            config.signal?.removeEventListener("abort", cancelPoll)
            clearTimeout(timeout)
        }
    }
}
