import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { A2uiSurface, type ReactCatalogComponent } from '@a2ui/react';
import {
  MessageProcessor,
  basicCatalog,
  injectBasicCatalogStyles,
  type ActionPayload,
  type SurfaceModel,
} from '@a2ui/web_core/v1_0';
import { express, messages } from 'virtual:a2ui-sample';
import './preview.css';

injectBasicCatalogStyles();

export function mountA2uiPreview(root: HTMLElement) {
  createRoot(root).render(<A2uiPreview />);
}

function A2uiPreview() {
  const [note, setNote] = useState('The sentence under the card is ordinary app code. The card above it is A2UI.');
  const [processor] = useState(() => {
    const session = new MessageProcessor<ReactCatalogComponent>(
      [basicCatalog],
      (action: ActionPayload) => {
        setNote(`The card sent “${action.name}” back to the app. No model was asked.`);
      },
      { version: '1.0' },
    );
    session.processMessages(messages);
    return session;
  });
  const [surfaces, setSurfaces] = useState<SurfaceModel<ReactCatalogComponent>[]>(() =>
    Array.from(processor.getSurfaces().values()),
  );

  useEffect(() => {
    const sync = () => setSurfaces(Array.from(processor.getSurfaces().values()));
    const created = processor.onSurfaceCreated(sync);
    const deleted = processor.onSurfaceDeleted(sync);
    return () => {
      created.unsubscribe();
      deleted.unsubscribe();
    };
  }, [processor]);

  return <div className="a2ui-preview">
    <main>
      <h1>A2UI, in TypeScript</h1>
      <p className="lede">TypeScript compiled a short Express description into v1.0 messages. React is drawing them with the basic catalog.</p>
      <div className="card-slot">
        {surfaces.map(surface => <A2uiSurface key={surface.id} surface={surface} />)}
      </div>
      <p className="note">{note}</p>
      <details>
        <summary>What the agent SDK compiled</summary>
        <h2>Express</h2>
        <pre>{express}</pre>
        <h2>Messages</h2>
        <pre>{JSON.stringify(messages, null, 2)}</pre>
      </details>
    </main>
  </div>;
}
