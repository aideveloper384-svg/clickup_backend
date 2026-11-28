"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter, usePathname } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { bootstrapCurrentUser } from "@/lib/supabase/auth";
import { LoadingScreen } from "@/components/LoadingScreen";

const WORKSPACE_ROUTE = /^\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\/|$)/i;
const initializedUsers = new Set<string>();

export const AuthGuard = ({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) => {
  const [isLoading, setIsLoading] = useState(true);
  const router = useRouter();
  const pathname = usePathname();
  const pathRef = useRef(pathname);
  pathRef.current = pathname;

  useEffect(() => {
    let active = true;
    const supabase = createClient();

    const ensureBootstrap = (userId: string) => {
      if (initializedUsers.has(userId)) return;
      initializedUsers.add(userId);
      bootstrapCurrentUser().catch((error) => {
        initializedUsers.delete(userId);
        console.error("User initialization failed:", error);
      });
    };

    const handleUser = (userId: string | null) => {
      if (!active) return;
      const currentPath = pathRef.current;
      if (!userId) {
        const isPublicPath =
          currentPath === "/login" ||
          currentPath.startsWith("/signup") ||
          currentPath.startsWith("/auth/");
        if (!isPublicPath) router.push("/login");
        setIsLoading(false);
        return;
      }
      if (WORKSPACE_ROUTE.test(currentPath)) ensureBootstrap(userId);
      setIsLoading(false);
    };

    supabase.auth.getUser().then(({ data }) => handleUser(data.user?.id ?? null));

    const { data } = supabase.auth.onAuthStateChange((_event, session) => {
      handleUser(session?.user?.id ?? null);
    });

    return () => {
      active = false;
      data.subscription.unsubscribe();
    };
  }, [router]);

  return (
    <div className="relative w-screen min-h-screen">
      <LoadingScreen isLoading={isLoading} />
      <div className={`absolute inset-0 z-10 ${isLoading ? "invisible" : "visible"}`}>
        {children}
      </div>
    </div>
  );
};
