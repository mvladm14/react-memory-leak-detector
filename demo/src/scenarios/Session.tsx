import { useEffect } from "react";

// The timer's callback is created outside the component and uses nothing of it.
// The component is freed; the timer, and the session it refreshes, live on.

class UserSession {
  refreshes = 0;
}

function keepAlive(session: UserSession) {
  return setInterval(function refresh() {
    session.refreshes += 1;
  }, 1000);
}

export function LeakySession() {
  useEffect(() => {
    keepAlive(new UserSession());
  }, []);
  return <p>signed in</p>;
}

export function FixedSession() {
  useEffect(() => {
    const id = keepAlive(new UserSession());
    return () => clearInterval(id);
  }, []);
  return <p>signed in</p>;
}
