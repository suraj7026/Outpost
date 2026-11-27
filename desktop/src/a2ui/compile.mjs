import { A2uiGenerator, CatalogConfig } from '@a2ui/agent';
import { basicCatalog, MessageProcessor } from '@a2ui/web_core/v1_0';

export const sampleExpress = `<a2ui>
surface("outpost")
$/title = "Hello from Outpost"
$/body = "This card was written as A2UI Express and checked by the TypeScript agent SDK."
root = Card(body)
body = Column([heading, copy, acknowledge])
heading = Text($/title)
copy = Text($/body)
label = Text("Noted")
acknowledge = Button(label, "primary", Event("acknowledge"))
</a2ui>`;

export function compileSample(express = sampleExpress) {
  const generator = new A2uiGenerator([new CatalogConfig(basicCatalog)]);
  const renderer = new MessageProcessor([basicCatalog], undefined, { version: '1.0' });
  const capabilities = renderer.getRendererCapabilities({ versions: ['1.0'] });
  const processor = generator.createProcessor(capabilities);
  const parts = processor.parseResponse(express);
  const messages = parts.flatMap(part => part.type === 'a2ui' ? part.a2ui : []);
  renderer.processMessages(messages);
  return { messages, surfaceCount: renderer.getSurfaces().size };
}
