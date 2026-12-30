import { Link } from 'react-router-dom';
import { Compass } from 'lucide-react';
import { Button, Card } from '@/components/ui';

export default function NotFoundPage() {
  return (
    <div className="flex min-h-[60vh] items-center justify-center">
      <Card className="max-w-md px-8 py-10 text-center">
        <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-md border border-line bg-paper text-muted">
          <Compass className="h-5 w-5" />
        </div>
        <div className="mt-4 font-mono text-2xs uppercase tracking-[0.16em] text-muted">Error 404</div>
        <h1 className="mt-2 text-xl font-semibold text-ink">This page does not exist</h1>
        <p className="mt-2 text-[13px] leading-5 text-muted">
          The link may be outdated, or the record belongs to a different workspace. Nothing was changed.
        </p>
        <div className="mt-5 flex justify-center gap-2">
          <Link to="/">
            <Button variant="dark">Back to overview</Button>
          </Link>
          <Link to="/projects">
            <Button variant="secondary">Open projects</Button>
          </Link>
        </div>
      </Card>
    </div>
  );
}
