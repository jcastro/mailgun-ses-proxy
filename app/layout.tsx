import type { Metadata } from "next"

export const metadata: Metadata = {
    title: "Mailgun → SES Proxy",
    description: "Mailgun-to-SES email proxy with newsletter delivery pipeline",
}

export default function RootLayout({ children }: { children: React.ReactNode }) {
    return (
        <html lang="en">
            <head>
                {/* eslint-disable-next-line @next/next/no-page-custom-font -- App Router root layout is shared by every page. */}
                <link
                    href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap"
                    rel="stylesheet"
                />
            </head>
            <body>{children}</body>
        </html>
    )
}
