# DAY 02 — Frontend Design System

## A. Day and Phase
Day 02 | Phase 1 | Frontend application shell, navigation, design system, light/dark theme.

## B. Context
PE Hub frontend is Next.js App Router. Today build the application shell, navigation, design system, themes.

## C. Prerequisites
Day 01 monorepo exists. If missing, create minimal Next.js app first.

## D. Scope
- shadcn/ui setup, Tailwind config, theme provider (next-themes).
- App shell with sidebar navigation, top bar, user menu placeholder.
- Design tokens: colors, spacing, typography.
- Light/dark themes.
- Reusable components: Button, Card, Input, etc.
- Responsive layout.

## E. Functional Requirements
- Sidebar with nav links (Dashboard, Projects, Scripts, Runs, Reports, Settings).
- Theme toggle persists.
- Accessible focus states.
- Loading/empty/error state components.

## F. Technical Implementation Guidance
- components/ui/* shadcn.
- app/(app)/layout.tsx shell.
- lib/theme, lib/utils cn().
- Dark mode via class strategy.

## G. UI/UX Requirements
- Modern enterprise SaaS look, clean, high density, professional typography, consistent spacing. Inspiration Datadog/Grafana/Linear/Vercel without copying.

## H. Security Requirements
- No secrets in client bundle. CSP headers baseline.

## I. Testing Requirements
- Component render tests (Vitest/RTL) for shell and theme toggle.

## J. Acceptance Criteria
- Shell renders, theme toggles, responsive, accessible.

## K. Documentation
- docs/FRONTEND_DESIGN_SYSTEM.md.

## L. Git and Repository Discipline
Inspect status, preserve changes, review diff, no destructive ops, no commit unless requested.

## M. Final Completion Report
Standard report. STOP.
