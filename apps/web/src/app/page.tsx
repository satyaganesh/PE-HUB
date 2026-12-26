import Link from "next/link";

export default function Home() {
  return (
    <div className="flex flex-col flex-1 items-center justify-center bg-zinc-50 font-sans dark:bg-black py-24 px-4">
      <main className="flex-1 w-full max-w-2xl flex-col items-center justify-center text-center sm:items-start sm:text-left">
        <h1 className="text-4xl font-bold tracking-tight text-black dark:text-zinc-50 sm:text-5xl">
          Performance Testing Platform
        </h1>
        <p className="mt-6 text-lg text-zinc-600 dark:text-zinc-400 sm:text-xl">
          Run, monitor, and analyze k6 load tests across your organizations.
        </p>
        <div className="mt-10 flex flex-col gap-4 sm:flex-row sm:justify-center">
          <Link
            href="/login"
            className="flex h-12 w-full items-center justify-center gap-2 rounded-full bg-black px-5 text-white transition-colors hover:bg-zinc-900 md:w-auto sm:text-center"
          >
            Sign in
          </Link>
          <Link
            href="/register"
            className="flex h-12 w-full items-center justify-center gap-2 rounded-full border border-black/[.08] px-5 text-black transition-colors hover:bg-black/[.04] md:w-auto sm:text-center"
          >
            Create account
          </Link>
        </div>
      </main>
    </div>
  );
}
