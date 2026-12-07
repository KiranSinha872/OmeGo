import "./globals.css";

export const metadata = {
  title: "OmeGo - Random Video Chat",
  description: "Privacy-first anonymous 1-on-1 video chat"
};

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
