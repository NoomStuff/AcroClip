import { Component } from "react";
import type { ReactNode } from "react";
import { TriangleAlert } from "lucide-react";
import { Button, Empty } from "./ui";

// Without this boundary, a render error unmounts the whole window while capture keeps running.
export class PageBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
   override state = { failed: false };

   static getDerivedStateFromError(): { failed: boolean } {
      return { failed: true };
   }

   override render(): ReactNode {
      if (!this.state.failed) return this.props.children;
      return (
         <Empty icon={<TriangleAlert size={38} />} title="Whoops!" detail="Something went wrong trying to show this page.">
            <Button onClick={() => this.setState({ failed: false })}>Reload page</Button>
         </Empty>
      );
   }
}
