import { defineTool } from "@deepseek-ai/dsh-tools";

export const randomNumberTool = defineTool({
    name: "random_number",
    description: "Returns a random integer from 1 to 100.",
    parameters: {},

    output: {
        schema: {
            type: "number"
        },

        render: (_args, value) => [
            {
                type: "text",
                text: String(value)
            }
        ]
    },

    async execute() 
    {
        const value = Math.floor(Math.random() * 100) + 1;
        return value;
    }
});