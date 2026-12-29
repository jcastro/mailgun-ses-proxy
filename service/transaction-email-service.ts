import { SendEmailCommand } from "@aws-sdk/client-sesv2"
import { sesSystemClient } from "./aws/awsHelper"
import logger from "@/lib/core/logger"
import { prisma } from "@/service/database/db"
import { EmailPayload } from "./validation-service/validation"

const log = logger.child({ service: "service:transactional-email-service" })

function formatEmail(email: EmailPayload) {
    if (!process.env.TRANSACTIONAL_CONFIGURATION_SET_NAME)
        throw "env variable TRANSACTIONAL_CONFIGURATION_SET_NAME is not defined"
    return {
        ConfigurationSetName: process.env.TRANSACTIONAL_CONFIGURATION_SET_NAME,
        FromEmailAddress: email.from,
        Destination: {
            ToAddresses: email.to,
        },
        ReplyToAddresses: email.replyTo ? [email.replyTo] : [],
        FeedbackForwardingEmailAddress: email.replyTo || email.from,
        Content: {
            Simple: {
                Subject: {
                    Data: email.subject,
                },
                Body: {
                    Html: {
                        Data: email.html,
                    },
                },
            },
        },
    }
}


export async function sendSystemMail(email: EmailPayload) {
    if (!email.to) throw new Error("Email to address is required")

    const cmd = new SendEmailCommand(formatEmail(email))
    const resp = await sesSystemClient().send(cmd)

    if (resp.MessageId) {
        const messageId = resp.MessageId
        const persist = process.env.PERSIST_SYSTEM_CONTENTS === "true"
        const create = {
            messageId, toEmail: email.to.join(","), fromEmail: email.from, status: "sent" as const,
            subject: persist ? email.subject : "", contents: persist ? email.html : "",
        }
        // SES acceptance cannot be undone. Only repeat the idempotent local write.
        for (let attempt = 1; attempt <= 2; attempt++) {
            try {
                const { id } = await prisma.systemMails.upsert({
                    where: { messageId }, select: { id: true }, create, update: {},
                })
                return { messageId, dbId: id }
            } catch (err) {
                if (attempt === 2) log.error({ err, messageId }, "SES accepted system mail but receipt was not persisted")
            }
        }
        return { messageId, dbId: null }
    }

    log.error("SES returned no system mail message ID")
    throw new Error("Failed to send email");
}

