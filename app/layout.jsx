import "./globals.css";

export const metadata = {
  title: "OmeGo - Random Video Chat",
  description: "Privacy-first anonymous 1-on-1 video chat"
};

export const viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  userScalable: false
};

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
