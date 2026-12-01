import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { callTool, tools } from './client.mjs'

export async function serve(version) {
  const server = new Server({ name: 'dsh-review', version }, { capabilities: { tools: {} } })
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }))
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      const data = await callTool(params.name, params.arguments)
      return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data }
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: error.message }] }
    }
  })
  await server.connect(new StdioServerTransport())
}
