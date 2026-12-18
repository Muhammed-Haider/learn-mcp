import { useStockroomApp } from "./useStockroomApp";

// A stand-in body for a widget whose real UI comes in a later instruction of
// this step. It proves the pipeline end to end: the bundle loads in the
// host's iframe, connects, follows the host's theme and receives the result.
export function Placeholder({ name, title }: { name: string; title: string }) {
  const { isConnected, error, result } = useStockroomApp(name);

  if (error) return <p className="sr-error">Couldn't connect to the chat: {error.message}</p>;
  return (
    <section aria-live="polite">
      <h1 style={{ fontSize: "1rem", margin: "0 0 4px" }}>{title}</h1>
      <p className="sr-muted" style={{ margin: 0 }}>
        {!isConnected ? "Connecting…" : result ? "Result received." : "Waiting for the tool's result…"}
      </p>
    </section>
  );
}
