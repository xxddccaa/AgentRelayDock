"use client";

import { Suspense } from "react";
import { RelayCommandCenterPage } from "@multica/views/issues/components";
import { ErrorBoundary } from "@multica/ui/components/common/error-boundary";

export default function Page() {
  return (
    <ErrorBoundary>
      <Suspense fallback={null}>
        <RelayCommandCenterPage />
      </Suspense>
    </ErrorBoundary>
  );
}
