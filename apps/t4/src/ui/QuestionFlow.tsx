/** Answers an agent's questions (T3 Code's "user input request") one at a time. */
import { Box, } from "ink";
import { Text } from "./theme.tsx";
import React, { useState } from "react";

import type { TurnItem } from "../store/sessionFile.ts";
import { Input } from "./Input.tsx";
import { Picker } from "./Picker.tsx";

type Question = Extract<TurnItem, { type: "user_input_request" }>["questions"][number];

const CUSTOM = "\u0000custom";

export function QuestionFlow({
  questions,
  onDone,
}: {
  questions: ReadonlyArray<Question>;
  onDone: (answers: Record<string, unknown>) => void;
}) {
  const [index, setIndex] = useState(0);
  const [answers, setAnswers] = useState<Record<string, unknown>>({});
  const [typing, setTyping] = useState(false);
  const question = questions[index];
  if (question === undefined) return null;

  const record = (value: unknown) => {
    const next = { ...answers, [question.id]: value };
    setTyping(false);
    if (index + 1 >= questions.length) onDone(next);
    else {
      setAnswers(next);
      setIndex(index + 1);
    }
  };
  const progress = questions.length > 1 ? ` (${index + 1}/${questions.length})` : "";

  if (question.options.length === 0 || typing) {
    return (
      <Box flexDirection="column">
        <Text tone="warning" bold>
          ? {question.header}
          {progress}
        </Text>
        <Text>{question.question}</Text>
        <Input active history={[]} placeholder="Type your answer and press Enter" onSubmit={(text) => text.trim() && record(text.trim())} />
      </Box>
    );
  }
  const options = [
    ...question.options.map((o) => ({ label: o.label, hint: o.description, value: o.value ?? o.label })),
    ...(question.allowCustomAnswer !== false ? [{ label: "Something else…", value: CUSTOM }] : []),
  ];
  return (
    <Picker
      key={question.id}
      title={`? ${question.header}${progress}`}
      subtitle={question.question}
      options={options}
      numbered
      tone="warning"
      onPick={(value) => {
        if (value === CUSTOM) setTyping(true);
        else record(question.multiSelect ? [value] : value);
      }}
    />
  );
}
