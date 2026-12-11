import type { Metadata } from "next"
import localFont from "next/font/local"
import "./globals.css"
import { Toaster } from "@/components/ui/sonner"

// Self-hosted (app/fonts/, Latin subset, SIL OFL 1.1) instead of next/font/google:
// the Google loader fetches CSS at build time and intermittently got a response it
// could not parse, failing the deploy. Local files make the build network-free.

const geistSans = localFont({
  src: "./fonts/geist-100-900.woff2",
  variable: "--font-geist-sans",
  weight: "100 900",
})

const geistMono = localFont({
  src: "./fonts/geist-mono-100-900.woff2",
  variable: "--font-geist-mono",
  weight: "100 900",
})

const newsreader = localFont({
  src: [
    { path: "./fonts/newsreader-400-600.woff2", weight: "400 600", style: "normal" },
    { path: "./fonts/newsreader-400-600-italic.woff2", weight: "400 600", style: "italic" },
  ],
  variable: "--font-newsreader",
  display: "swap",
})

const ibmPlexMono = localFont({
  src: [
    { path: "./fonts/ibm-plex-mono-400.woff2", weight: "400", style: "normal" },
    { path: "./fonts/ibm-plex-mono-500.woff2", weight: "500", style: "normal" },
  ],
  variable: "--font-ibm-plex-mono",
  display: "swap",
})

// The body workhorse — previously referenced in CSS but never loaded, so all
// body text silently fell back to system-ui.
const ibmPlexSans = localFont({
  src: "./fonts/ibm-plex-sans-400-600.woff2",
  variable: "--font-ibm-plex-sans",
  weight: "400 600",
  display: "swap",
})

export const metadata: Metadata = {
  metadataBase: new URL("https://osspath.com"),
  title: {
    default: "OSSPath — Find Your Path to a Rust Engineering Job",
    template: "%s | OSSPath",
  },
  description:
    "Evidence-based career routes for Rust engineers: skills that matter, real repositories that prove them, and companies that hire — computed from thousands of production Rust codebases.",
  keywords: ["rust jobs", "rust career path", "rust ecosystem", "open source rust", "rust grants", "remote rust engineering", "become a rust developer"],
  authors: [{ name: "Adarsh" }],
  openGraph: {
    title: "OSSPath — Find Your Path to a Rust Engineering Job",
    description:
      "Evidence-based career routes for Rust engineers: the skills that matter, real repositories that prove them, and the companies that hire — computed from thousands of production Rust codebases.",
    url: "/",
    siteName: "OSSPath",
    type: "website",
    images: [{ url: "/opengraph-image", width: 1200, height: 630 }],
  },
  twitter: {
    card: "summary_large_image",
    title: "OSSPath",
    description: "See what real Rust projects actually use — crate adoption, companions, and health from thousands of indexed codebases.",
    images: ["/opengraph-image"],
  },
  robots: { index: true, follow: true },
  icons: {
    icon: [
      { url: "/icon-dark.svg",  type: "image/svg+xml", media: "(prefers-color-scheme: dark)" },
      { url: "/icon-light.svg", type: "image/svg+xml", media: "(prefers-color-scheme: light)" },
      { url: "/favicon.ico",    sizes: "any" },
    ],
    apple: { url: "/apple-icon.png", sizes: "180x180" },
  },
}

// Reads preferences before React hydrates — prevents flash of wrong theme
const preferencesScript = `
(function(){
  try {
    var t = localStorage.getItem('ui-theme') || 'graphite';
    var d = localStorage.getItem('ui-density') || 'comfortable';
    document.documentElement.setAttribute('data-theme', t);
    document.documentElement.setAttribute('data-density', d);
    if (t !== 'light') document.documentElement.classList.add('dark');
  } catch(e) {}
  try {
    var et = localStorage.getItem('e-theme');
    if (et) document.documentElement.setAttribute('data-e-theme', et);
  } catch(e) {}
})()
`

export default function RootLayout({
  children,
}: {
  children: React.ReactNode
}) {
  return (
    <html
      lang="en"
      suppressHydrationWarning
      className={`${geistSans.variable} ${geistMono.variable} ${newsreader.variable} ${ibmPlexMono.variable} ${ibmPlexSans.variable} h-full`}
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: preferencesScript }} />
      </head>
      <body className="min-h-full flex flex-col bg-background text-foreground">
        {children}
        <Toaster />
      </body>
    </html>
  )
}
