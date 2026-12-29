#!/usr/bin/env python3
"""
Optional QLoRA Fine-Tuning & Ollama Modelfile Export Script
Hardware target: Windows 11 / Linux NVIDIA RTX 3060 (12 GB VRAM)
Trains on verified exported channel JSONL datasets without affecting active production until evaluated.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path


def build_modelfile(gguf_or_adapter_dir: Path, base_ollama_model: str = "qwen3:8b") -> Path:
    modelfile_path = gguf_or_adapter_dir / "Modelfile"
    content = f"""FROM {base_ollama_model}
ADAPTER {gguf_or_adapter_dir.resolve()}
PARAMETER temperature 0.65
PARAMETER num_ctx 4096
SYSTEM "You are a channel-tuned AI creator assistant trained on verified winning scripts and style examples."
"""
    modelfile_path.write_text(content, encoding="utf-8")
    return modelfile_path


def validate_jsonl_dataset(dataset_path: Path) -> int:
    count = 0
    for idx, line in enumerate(dataset_path.read_text(encoding="utf-8").splitlines(), start=1):
        line = line.strip()
        if not line:
            continue
        rec = json.loads(line)
        if not rec.get("instruction") or not rec.get("output"):
            raise ValueError(f"Line {idx} missing instruction/output fields.")
        count += 1
    if count < 5:
        raise ValueError(f"At least 5 curated examples recommended for QLoRA (found {count}).")
    return count


def main() -> None:
    parser = argparse.ArgumentParser(description="QLoRA fine-tuning pipeline for local Ollama creator models.")
    parser.add_argument("--dataset", required=True, help="Path to exported training JSONL dataset.")
    parser.add_argument("--base-model", default="Qwen/Qwen2.5-7B-Instruct", help="HuggingFace base model ID.")
    parser.add_argument("--ollama-base", default="qwen3:8b", help="Base Ollama tag for Modelfile export.")
    parser.add_argument("--output-dir", default="./artifacts/channel-lora", help="Output directory for LoRA adapters.")
    parser.add_argument("--epochs", type=int, default=2)
    parser.add_argument("--batch-size", type=int, default=1)
    parser.add_argument("--dry-run", action="store_true", help="Validate dataset and write Modelfile template without GPU training.")
    args = parser.parse_args()

    dataset_path = Path(args.dataset)
    output_dir = Path(args.output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)

    sample_count = validate_jsonl_dataset(dataset_path)
    print(f"[QLoRA] Validated {sample_count} training records from {dataset_path}.")

    if args.dry_run:
        mf = build_modelfile(output_dir, args.ollama_base)
        print(f"[QLoRA] Dry-run complete. Modelfile written to {mf}.")
        return

    import torch
    from datasets import load_dataset
    from peft import LoraConfig, get_peft_model, prepare_model_for_kbit_training
    from transformers import AutoModelForCausalLM, AutoTokenizer, BitsAndBytesConfig, TrainingArguments
    from trl import SFTTrainer

    bnb_cfg = BitsAndBytesConfig(
        load_in_4bit=True,
        bnb_4bit_quant_type="nf4",
        bnb_4bit_compute_dtype=torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float16,
    )
    tokenizer = AutoTokenizer.from_pretrained(args.base_model)
    if tokenizer.pad_token is None:
        tokenizer.pad_token = tokenizer.eos_token

    model = AutoModelForCausalLM.from_pretrained(
        args.base_model,
        quantization_config=bnb_cfg,
        device_map="auto",
    )
    model = prepare_model_for_kbit_training(model)

    lora_cfg = LoraConfig(
        r=16,
        lora_alpha=32,
        target_modules=["q_proj", "k_proj", "v_proj", "o_proj"],
        lora_dropout=0.05,
        bias="none",
        task_type="CAUSAL_LM",
    )
    model = get_peft_model(model, lora_cfg)

    ds = load_dataset("json", data_files=str(dataset_path), split="train")

    def format_prompt(example: dict) -> str:
        return f"### Instruction:\n{example['instruction']}\n\n### Input:\n{example.get('input', '')}\n\n### Response:\n{example['output']}"

    train_args = TrainingArguments(
        output_dir=str(output_dir),
        num_train_epochs=args.epochs,
        per_device_train_batch_size=args.batch_size,
        gradient_accumulation_steps=4,
        learning_rate=2e-4,
        fp16=not torch.cuda.is_bf16_supported(),
        bf16=torch.cuda.is_bf16_supported(),
        logging_steps=5,
        save_strategy="epoch",
        optim="paged_adamw_8bit",
    )

    trainer = SFTTrainer(
        model=model,
        train_dataset=ds,
        args=train_args,
        formatting_func=format_prompt,
    )
    trainer.train()
    model.save_pretrained(str(output_dir))
    tokenizer.save_pretrained(str(output_dir))

    mf = build_modelfile(output_dir, args.ollama_base)
    print(f"[QLoRA] Finished. Register in Ollama with: ollama create my-channel-model -f {mf}")


if __name__ == "__main__":
    main()
