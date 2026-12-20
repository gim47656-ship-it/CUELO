"use client";

import { useMemo, type MouseEvent } from "react";
import ReactMarkdown from "react-markdown";
import { getFileDirectory } from "@/lib/file-paths";
import { resolveLocalFileHref, resolveLocalFileLink, type OpenFileHandler } from "@/lib/file-links";
import { parseFrontmatter } from "@/lib/frontmatter";
import { markdownFileLinkRehypePlugins, markdownFileLinkUrlTransform, markdownPreviewRehypePlugins, markdownPreviewRemarkPlugins, normalizeDisplayMath } from "@/lib/markdown";
import { CodeBlock, MermaidBlock } from "../MermaidBlock";
import { FrontmatterCard } from "../FrontmatterCard";
import { getFileApiUrl } from "./file-api";

/** Rendered markdown file: frontmatter card, mermaid/code blocks, local file links and images through the file API. */
export function MarkdownPreview({ content, filePath, cwd, sourceSessionId, onOpenFile }: {
  content: string;
  filePath: string;
  cwd?: string;
  sourceSessionId?: string | null;
  onOpenFile?: OpenFileHandler;
}) {
  const markdownPreview = useMemo(() => normalizeDisplayMath(content), [content]);
  const frontmatter = useMemo(() => parseFrontmatter(content), [content]);
  const markdownDirectory = getFileDirectory(filePath);

  return (
    <div
      className="markdown-body markdown-file-preview"
      style={{ padding: "24px 32px" }}
    >
      {frontmatter?.data && <FrontmatterCard data={frontmatter.data} />}
      <ReactMarkdown
        remarkPlugins={markdownPreviewRemarkPlugins}
        rehypePlugins={onOpenFile ? markdownFileLinkRehypePlugins : markdownPreviewRehypePlugins}
        urlTransform={onOpenFile ? markdownFileLinkUrlTransform : undefined}
        components={{
          code({ className, children, ...props }) {
            const lang = className?.replace("language-", "").toLowerCase() ?? "";
            const raw = String(children);
            const isBlock = className?.includes("language-") || raw.includes("\n");
            if (isBlock) {
              if (lang === "mermaid") {
                return <MermaidBlock code={raw.replace(/\n$/, "")} />;
              }
              return <CodeBlock code={raw.replace(/\n$/, "")} lang={lang} />;
            }
            return (
              <code className={className} {...props}>
                {children}
              </code>
            );
          },
          pre({ children }) {
            // Render the code block directly — CodeBlock provides its own wrapping.
            // For non-mermaid blocks, pass through to default pre rendering.
            return <>{children}</>;
          },
          a({ href, children, ...props }) {
            delete props.node;
            const linkedFile = onOpenFile
              ? resolveLocalFileLink(href, markdownDirectory, cwd ?? markdownDirectory)
              : null;
            if (!linkedFile || !onOpenFile) {
              return <a href={href?.startsWith("file:") ? undefined : href} {...props}>{children}</a>;
            }

            const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
              if (event.defaultPrevented || event.button !== 0) return;
              if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              onOpenFile(linkedFile.filePath, linkedFile.lines);
            };

            return <a href={href} {...props} onClick={handleClick}>{children}</a>;
          },
          img({ src, alt, ...props }) {
            delete props.node;
            const imagePath = typeof src === "string"
              ? resolveLocalFileHref(src, markdownDirectory, cwd ?? markdownDirectory)
              : null;
            const imageSrc = imagePath
              ? getFileApiUrl(imagePath, "read", sourceSessionId)
              : src;
            // Dynamic local paths are served directly by the file API.
            // eslint-disable-next-line @next/next/no-img-element
            return <img src={imageSrc} alt={alt ?? ""} loading="lazy" {...props} />;
          },
          table({ children }) {
            return (
              <div className="markdown-table-wrap">
                <table>{children}</table>
              </div>
            );
          },
        }}
      >
        {markdownPreview}
      </ReactMarkdown>
    </div>
  );
}
