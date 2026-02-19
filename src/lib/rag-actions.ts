"use server";

import { db } from "@/db";
import { documents, documentChunks, workspaces } from "@/db/schema";
import { getSession } from "@/lib/auth";
import { eq, sql as drizzleSql, desc } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { GoogleGenerativeAI } from "@google/generative-ai";

// Initialize Gemini Client
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY || "");

// Simple chunking function
function chunkText(text: string, chunkSize: number = 1000, overlap: number = 200): string[] {
    const chunks: string[] = [];
    let start = 0;

    while (start < text.length) {
        let end = start + chunkSize;

        if (end < text.length) {
            const nextNewline = text.indexOf('\n', end - 100);
            if (nextNewline !== -1 && nextNewline < end + 100) {
                end = nextNewline + 1;
            } else {
                const nextPeriod = text.indexOf('. ', end - 100);
                if (nextPeriod !== -1 && nextPeriod < end + 100) {
                    end = nextPeriod + 2;
                }
            }
        }

        chunks.push(text.slice(start, end).trim());
        start = end - overlap;
        if (start < 0) start = 0;
        if (start >= text.length - overlap && chunks.length > 1) break;
    }

    return chunks.filter(c => c.length > 50);
}

export async function createWorkspace(name: string) {
    const session = await getSession();
    if (!session?.userId) return { error: "Unauthorized" };

    try {
        const [workspace] = await db.insert(workspaces).values({
            userId: session.userId,
            name: name,
        }).returning();
        revalidatePath("/dashboard/workspaces");
        return { success: true, workspaceId: workspace.id };
    } catch (error) {
        console.error("Create workspace error:", error);
        return { error: "Failed to create workspace" };
    }
}

export async function getWorkspaces() {
    const session = await getSession();
    if (!session?.userId) return [];

    try {
        return await db.select().from(workspaces).where(eq(workspaces.userId, session.userId)).orderBy(desc(workspaces.createdAt));
    } catch (error) {
        console.error("Error fetching workspaces:", error);
        return [];
    }
}
 
 export async function getWorkspace(workspaceId: number) {
     const session = await getSession();
     if (!session?.userId) return { error: "Unauthorized" };
 
     try {
         const [workspace] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId)).limit(1);
         if (!workspace) return { error: "Workspace not found" };
         if (workspace.userId !== session.userId) return { error: "Unauthorized" };
         
         return { success: true, workspace };
     } catch (error) {
         console.error("Error fetching workspace:", error);
         return { error: "Failed to fetch workspace" };
     }
 }

export async function getWorkspaceDocuments(workspaceId: number) {
    const session = await getSession();
    if (!session?.userId) return [];

    try {
        return await db.select().from(documents).where(eq(documents.workspaceId, workspaceId));
    } catch (error) {
        console.error("Error fetching workspace documents:", error);
        return [];
    }
}

// Singleton for pipeline
let embeddingPipeline: any = null;

async function getPipeline() {
    if (!embeddingPipeline) {
        const { pipeline } = await import("@xenova/transformers");
        // Use a model that has 384 dimensions to match DB schema
        embeddingPipeline = await pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2');
    }
    return embeddingPipeline;
}

async function generateEmbedding(text: string): Promise<number[] | null> {
    try {
        const pipe = await getPipeline();
        const output = await pipe(text, { pooling: 'mean', normalize: true });
        return Array.from(output.data);
    } catch (error) {
        console.error("Embedding generation error:", error);
        return null;
    }
}

export async function uploadDocument(formData: FormData) {
    console.log("Starting uploadDocument action...");
    const session = await getSession();
    if (!session?.userId) {
        return { error: "You must be logged in to upload documents." };
    }

    const file = formData.get("file") as File;
    const workspaceIdStr = formData.get("workspaceId") as string;
    const workspaceId = parseInt(workspaceIdStr);

    if (!file) return { error: "No file provided." };
    if (isNaN(workspaceId)) return { error: "Invalid workspace ID provided." };

    try {
        console.log("Extracting file content...");
        let textContent = "";
        const arrayBuffer = await file.arrayBuffer();
        const buffer = Buffer.from(arrayBuffer);

        if (file.type === "application/pdf") {
            // Use pdf2json for robust parsing
            const { createRequire } = await import("module");
            const require = createRequire(import.meta.url);
            const PDFParser = require("pdf2json");

            textContent = await new Promise((resolve, reject) => {
                const pdfParser = new PDFParser(null, 1); // 1 = text content
                
                pdfParser.on("pdfParser_dataError", (errData: any) => {
                    console.error("PDF Parsing Error:", errData.parserError);
                    reject(new Error(errData.parserError));
                });

                pdfParser.on("pdfParser_dataReady", (pdfData: any) => {
                   try {
                        // Try getRawTextContent first
                         const rawText = pdfParser.getRawTextContent();
                         if (typeof rawText === 'string' && rawText.trim().length > 0) {
                             resolve(rawText);
                             return;
                         }
                    } catch (e) {
                        // ignore and try manual extraction
                    }
                    
                    // Manual extraction from JSON structure if getRawTextContent fails or returns empty
                    try {
                        // pdfData is the JSON object. access formImage which contains Pages
                        const formImage = pdfData.formImage || pdfData;
                        if (!formImage.Pages) {
                             // Fallback attempts
                             resolve("");
                             return;
                        }

                        const text = formImage.Pages.map((page: any) => {
                            return page.Texts.map((t: any) => {
                                // T is URI encoded
                                return decodeURIComponent(t.R[0].T);
                            }).join(" ");
                        }).join("\n\n");
                        
                        resolve(text);
                    } catch (err) {
                        console.error("PDF Text Extraction Error:", err);
                        reject(new Error("Failed to extract text from PDF structure."));
                    }
                });

                try {
                    pdfParser.parseBuffer(buffer);
                } catch (e) {
                    reject(e);
                }
            });
        } else if (file.type === "text/plain") {
            textContent = buffer.toString("utf-8");
        } else {
            return { error: "Unsupported file type. Please upload PDF or Text files." };
        }

        if (!textContent || textContent.trim().length < 50) {
            return { error: "The document appears to be empty or a scanned image (OCR not supported). Please upload a text-searchable PDF." };
        }

        // 1. Create document record
        const [doc] = await db.insert(documents).values({
            userId: session.userId,
            workspaceId: workspaceId,
            name: file.name,
            type: file.type.includes("pdf") ? "pdf" : "text",
            content: textContent,
        }).returning();

        console.log(`Document created with ID: ${doc.id}, Content Length: ${textContent.length}`);

        // 2. Chunk text
        const chunks = chunkText(textContent);
        console.log(`Generated ${chunks.length} chunks from text.`);

        // 3. Generate embeddings and save chunks
        console.log("Generating embeddings for", chunks.length, "chunks...");
        const chunkValues = [];

        for (let i = 0; i < chunks.length; i++) {
            const chunk = chunks[i];
            const embedding = await generateEmbedding(chunk);

            if (embedding) {
                chunkValues.push({
                    documentId: doc.id,
                    content: chunk,
                    chunkIndex: i,
                    embedding: embedding,
                });
            } else {
                console.warn(`Failed to generate embedding for chunk ${i}`);
            }

            // Rate limiting check not strictly needed for gemini but good practice
            if (i % 5 === 0) await new Promise(resolve => setTimeout(resolve, 200));
        }
        
        console.log(`Successfully generated embeddings for ${chunkValues.length} chunks.`);

        if (chunkValues.length > 0) {
            // Batch insert
            const BATCH_SIZE = 50;
            for (let i = 0; i < chunkValues.length; i += BATCH_SIZE) {
                // Ensure embedding is formatted as a string for pgvector/Neon if native array fails
                const batch = chunkValues.slice(i, i + BATCH_SIZE).map(chunk => ({
                    ...chunk,
                    // Cast to any to bypass TS check if Drizzle expects number[]
                    embedding: chunk.embedding as any
                }));
                
                await db.insert(documentChunks).values(batch);
                console.log(`Inserted batch of ${Math.min(BATCH_SIZE, chunkValues.length - i)} chunks.`);
            }
        } else {
            console.warn("No chunks were generated/saved.");
        }

        revalidatePath(`/dashboard/workspaces/${workspaceId}`);
        return { success: "Document uploaded successfully.", documentId: doc.id };
    } catch (error) {
        console.error("Upload error:", error);
        return { error: "Failed to process document. " + (error as Error).message };
    }
}

export async function queryWorkspace(workspaceId: number, question: string) {
    const session = await getSession();
    if (!session?.userId) return { error: "Unauthorized" };

    try {
        const queryEmbedding = await generateEmbedding(question);
        let relevantChunks: any[] = [];

        if (queryEmbedding) {
            const similarity = drizzleSql<number>`1 - (${documentChunks.embedding} <=> ${JSON.stringify(queryEmbedding)}::vector)`;

            relevantChunks = await db.select({
                content: documentChunks.content,
                documentName: documents.name,
                similarity: similarity,
            })
                .from(documentChunks)
                .innerJoin(documents, eq(documentChunks.documentId, documents.id))
                .where(drizzleSql`${documents.workspaceId} = ${workspaceId} AND ${similarity} > 0.15`) // Lowered threshold for better recall
                .orderBy(desc(similarity))
                .limit(8);
        }

        if (relevantChunks.length === 0) {
            // Fallback to recent simple search if usage is low? Or just return no info.
             return { answer: "I couldn't find any relevant information in the workspace documents to answer your question." };
        }

        const context = relevantChunks.map(c => `Source: ${c.documentName}\nContent: ${c.content}`).join("\n\n---\n\n");

        // Generate Answer using Groq (if available) or Gemini
        const prompt = `
You are a helpful assistant. Answer the user's question based strictly on the provided context.
If the answer is not in the context, say that you don't know based on the provided documents.
Always cite the source document names when providing information.
Use Markdown formatting for lists and code blocks.

Context:
${context}

Question:
${question}

Answer:`;

        let answer = "";
        
        try {
            if (process.env.GROQ_API_KEY) {
                 const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        "Authorization": `Bearer ${process.env.GROQ_API_KEY}`,
                    },
                    body: JSON.stringify({
                        model: "llama-3.3-70b-versatile",
                        messages: [{ role: "user", content: prompt }],
                        temperature: 0,
                    }),
                });
                const data = await response.json();
                if (data.error) throw new Error("Groq API Error: " + data.error.message);
                answer = data.choices[0].message.content;
            } else {
                throw new Error("GROQ_API_KEY not set, using fallback.");
            }
        } catch (groqError) {
             console.warn("Groq failed or key missing, falling back to Gemini:", groqError);
             // Fallback to Gemini Chat
             const model = genAI.getGenerativeModel({ model: "gemini-pro" });
             const result = await model.generateContent(prompt);
             const response = await result.response;
             answer = response.text();
        }

        return { answer, sources: [...new Set(relevantChunks.map(c => c.documentName))] };

    } catch (error) {
        console.error("Query workspace error:", error);
        return { error: "Failed to generate answer. " + (error as Error).message };
    }
}

export async function deleteDocument(documentId: number) {
    const session = await getSession();
    if (!session?.userId) return { error: "Unauthorized" };

    try {
        // Verify ownership
        const [doc] = await db.select().from(documents).where(eq(documents.id, documentId)).limit(1);
        if (!doc) return { error: "Document not found" };
        if (doc.userId !== session.userId) return { error: "Unauthorized" };

        // Delete document (chunks will cascade if FK set, otherwise manual?)
        // Schema says: documentId: integer('document_id').references(() => documents.id, { onDelete: 'cascade' }).notNull(),
        // So chunks will be deleted automatically by Postgres if constraints enforced.
        // Assuming constraints are enforced. If not, manual delete:
        await db.delete(documentChunks).where(eq(documentChunks.documentId, documentId));
        
        await db.delete(documents).where(eq(documents.id, documentId));
        
        revalidatePath(`/dashboard/workspaces/${doc.workspaceId}`);
        return { success: true };
    } catch (error) {
        console.error("Delete document error:", error);
        return { error: "Failed to delete document" };
    }
}

export async function deleteWorkspace(workspaceId: number) {
    const session = await getSession();
    if (!session?.userId) return { error: "Unauthorized" };

    try {
        // Verify ownership
        const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId)).limit(1);
        if (!ws) return { error: "Workspace not found" };
        if (ws.userId !== session.userId) return { error: "Unauthorized" };

        // Get all documents to delete chunks first (if not cascading)
        const docs = await db.select().from(documents).where(eq(documents.workspaceId, workspaceId));
        
        for (const doc of docs) {
            // Check if we need to manually delete chunks? Yes, to be safe.
            await db.delete(documentChunks).where(eq(documentChunks.documentId, doc.id));
        }

        // Delete documents
        await db.delete(documents).where(eq(documents.workspaceId, workspaceId));

        // Delete workspace
        await db.delete(workspaces).where(eq(workspaces.id, workspaceId));

        revalidatePath("/dashboard/workspaces");
        return { success: true };
    } catch (error) {
        console.error("Delete workspace error:", error);
        return { error: "Failed to delete workspace" };
    }
}
