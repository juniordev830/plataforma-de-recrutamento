# Uma candidatura pendente por vaga

- Enquanto o POST de uma vaga está pendente, a interface não envia outro para a mesma vaga na mesma sessão, inclusive a partir da lista de salvas ou após redesenhar os cartões.
- Ambos os botões sinalizam indisponibilidade temporária. Falha libera a tentativa; sucesso atualiza a lista e não pode ser substituído pelo retorno de um clique concorrente para a mesma vaga.
- Não bloqueia vagas diferentes nem altera o contrato da API, o banco ou a garantia existente de unicidade. Ao trocar de sessão, um retorno pendente não afeta a nova sessão.
